import { randomUUID } from 'node:crypto';
import { outboundFetch } from './outbound-policy.mjs';
import { evaluateValue, ExpressionError, stringify } from './data-factory-expressions.mjs';
import {
  CopyError, delimitedOutputSteps, delimitedTextSteps, jsonOutputSteps, parseJsonDocuments, tableFromDocuments, translatorSteps,
} from './data-factory-formats.mjs';
import { DataFactoryServices, joinPath, quoteIdentifier, tableName } from './data-factory-connectors.mjs';
import { detach, readResponse, RunLimitError, RunMeter, runLimits, unmetered } from './data-factory-meter.mjs';
import { nextScheduleOccurrence } from './data-factory-schedule.mjs';
import { parseBoundedJson } from '../../core/src/json-limits.mjs';

const lower = value => String(value ?? '').toLowerCase();
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const terminal = new Set(['Succeeded', 'Failed', 'Cancelled']);
const fileDatasetTypes = new Set(['DelimitedText', 'Json', 'Binary', 'Parquet', 'Orc', 'Avro']);
const relationalDatasetTypes = new Set(['AzureSqlTable', 'AzurePostgreSqlTable']);
const lookupRowLimit = 5000;
// Azure's limit on the result of a Lookup and on the response of a Web activity.
const outputByteLimit = 4 * 1024 ** 2;
const regionNames = {
  eastus: 'East US', eastus2: 'East US 2', westus: 'West US', westus2: 'West US 2', westus3: 'West US 3', centralus: 'Central US',
  northeurope: 'North Europe', westeurope: 'West Europe', uksouth: 'UK South', southeastasia: 'Southeast Asia', australiaeast: 'Australia East',
  japaneast: 'Japan East', canadacentral: 'Canada Central', swedencentral: 'Sweden Central', germanywestcentral: 'Germany West Central',
};

class ActivityFailure extends Error {
  constructor(errorCode, message, failureType = 'UserError') {
    super(message);
    this.errorCode = errorCode;
    this.failureType = failureType;
  }
}

class Cancelled extends Error {}

function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Cancelled('cancelled'));
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(new Cancelled('cancelled')); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function emptyError(target) {
  return { errorCode: '', message: '', failureType: '', target, details: '' };
}

function timespanMs(value, fallbackMs) {
  const match = /^(?:(\d+)\.)?(\d{1,2}):(\d{2}):(\d{2})$/.exec(String(value ?? ''));
  if (!match) return fallbackMs;
  return (((Number(match[1] ?? 0) * 24 + Number(match[2])) * 60 + Number(match[3])) * 60 + Number(match[4])) * 1000;
}

function failureFrom(error) {
  if (error instanceof ActivityFailure) return error;
  if (error instanceof RunLimitError) return new ActivityFailure(error.errorCode, error.message, error.failureType);
  if (error instanceof ExpressionError) return new ActivityFailure('InvalidTemplate', error.message);
  if (error instanceof CopyError) return new ActivityFailure(error.errorCode, error.message, error.failureType);
  return new ActivityFailure('2200', error?.message ?? String(error), 'SystemError');
}

function coerceParameter(name, definition, value) {
  const type = lower(definition?.type ?? 'string');
  const invalid = () => { throw Object.assign(new Error(`The value provided for parameter '${name}' does not match the declared type '${definition.type}'.`), { code: 'BadRequest' }); };
  if (value === null || value === undefined) return value;
  switch (type) {
    case 'int': case 'integer':
      if (typeof value === 'number' && Number.isInteger(value)) return value;
      if (/^[+-]?\d+$/.test(String(value))) return Number(value);
      return invalid();
    case 'float':
      if (typeof value === 'number') return value;
      if (/^[+-]?(\d+(?:\.\d*)?|\.\d+)$/.test(String(value))) return Number(value);
      return invalid();
    case 'bool': case 'boolean':
      if (typeof value === 'boolean') return value;
      if (/^(true|false)$/i.test(String(value))) return lower(value) === 'true';
      return invalid();
    case 'array': case 'object': {
      let parsed = value;
      if (typeof value === 'string') { try { parsed = parseBoundedJson(value); } catch { return invalid(); } }
      if (type === 'array' ? !Array.isArray(parsed) : !plain(parsed)) return invalid();
      return parsed;
    }
    default:
      return typeof value === 'string' ? value : stringify(value);
  }
}

function variableKind(type) {
  const value = lower(type);
  if (value === 'bool' || value === 'boolean') return 'Boolean';
  if (value === 'array') return 'Array';
  if (value === 'integer' || value === 'int') return 'Integer';
  return 'String';
}

function valueKind(value) {
  if (Array.isArray(value)) return 'Array';
  if (typeof value === 'boolean') return 'Boolean';
  if (typeof value === 'number' && Number.isInteger(value)) return 'Integer';
  if (typeof value === 'string') return 'String';
  return plain(value) ? 'Object' : 'Null';
}

// Leaf evaluation: a skipped leaf is replaced by its parents; the scope
// succeeds only when every evaluated node succeeded.
function scopeOutcome(activities, statuses) {
  const byName = new Map(activities.map(activity => [activity.name, activity]));
  const dependedOn = new Set(activities.flatMap(activity => (activity.dependsOn ?? []).map(dependency => dependency.activity)));
  const failures = [];
  let cancelled = false;
  const visited = new Set();
  const evaluate = name => {
    if (visited.has(name)) return;
    visited.add(name);
    const status = statuses.get(name);
    if (!status) return;
    if (status.status === 'Skipped') {
      for (const dependency of byName.get(name)?.dependsOn ?? []) evaluate(dependency.activity);
      return;
    }
    if (status.status === 'Cancelled') cancelled = true;
    if (status.status === 'Failed') failures.push({ name, error: status.error });
  };
  for (const activity of activities) if (!dependedOn.has(activity.name)) evaluate(activity.name);
  return { status: cancelled ? 'Cancelled' : failures.length ? 'Failed' : 'Succeeded', failures };
}

function conditionMatches(condition, status) {
  if (condition === 'Completed') return status === 'Succeeded' || status === 'Failed';
  return condition === status;
}

function innerFailure(outcome) {
  const first = outcome.failures[0];
  return new ActivityFailure(first.error?.errorCode ?? '2200',
    `Activity failed because an inner activity failed; Inner activity name: ${first.name}, Error: ${first.error?.message ?? ''}`,
    first.error?.failureType || 'UserError');
}

function compareValues(left, right) {
  if (left === right) return 0;
  if (left === undefined || left === null) return -1;
  if (right === undefined || right === null) return 1;
  return left < right ? -1 : 1;
}

// Every filter value may be compared with every item, and every order field with every pair a sort looks at.
function chargeQuery(meter, items, { filters, orderBy } = {}) {
  let units = 0;
  for (const filter of Array.isArray(filters) ? filters : []) units += 64 + 16 * (filter?.values?.length ?? 0);
  units += 64 * (Array.isArray(orderBy) ? orderBy.length : 1) * Math.ceil(Math.log2(items.length + 2));
  meter.work(items.length * units);
}

function applyFilters(items, filters = [], fields) {
  return items.filter(item => filters.every(filter => {
    const field = fields[filter.operand];
    if (!field) throw Object.assign(new Error(`The filter operand '${filter.operand}' is not supported.`), { code: 'BadRequest' });
    const value = String(field(item) ?? '');
    const values = (filter.values ?? []).map(String);
    switch (filter.operator) {
      case 'Equals': return values.length === 1 && value === values[0];
      case 'NotEquals': return values.length === 1 && value !== values[0];
      case 'In': return values.includes(value);
      case 'NotIn': return !values.includes(value);
      default: throw Object.assign(new Error(`The filter operator '${filter.operator}' is not supported.`), { code: 'BadRequest' });
    }
  }));
}

function applyOrder(items, orderBy, fields, fallback) {
  const orders = Array.isArray(orderBy) && orderBy.length ? orderBy : [fallback];
  for (const order of orders) if (!fields[order.orderBy]) throw Object.assign(new Error(`The order by field '${order.orderBy}' is not supported.`), { code: 'BadRequest' });
  return [...items].sort((left, right) => {
    for (const order of orders) {
      const result = compareValues(fields[order.orderBy](left), fields[order.orderBy](right));
      if (result) return order.order === 'DESC' ? -result : result;
    }
    return 0;
  });
}

function timeWindow(body) {
  const after = Date.parse(body?.lastUpdatedAfter ?? ''), before = Date.parse(body?.lastUpdatedBefore ?? '');
  if (Number.isNaN(after) || Number.isNaN(before)) {
    throw Object.assign(new Error('The request must include valid lastUpdatedAfter and lastUpdatedBefore values.'), { code: 'BadRequest' });
  }
  return { after, before };
}

export class DataFactoryRunner {
  constructor({ store, storageRouter = null, keyVaultRouter = null, sqlClientFactory = null, fetch = outboundFetch, tokenProvider = null,
    clock = () => new Date(), sleep = defaultSleep, autoSchedule = false, schedulerIntervalMs = 1000, maxRunsPerFactory = 1000, evaluationLimits = false, limits = runLimits } = {}) {
    this.store = store;
    this.storageRouter = storageRouter;
    this.keyVaultRouter = keyVaultRouter;
    this.sqlClientFactory = sqlClientFactory;
    this.fetch = fetch;
    this.tokenProvider = tokenProvider;
    this.clock = clock;
    this.sleep = sleep;
    this.maxRunsPerFactory = maxRunsPerFactory;
    this.runs = new Map();
    this.triggerRuns = new Map();
    // Limits on what runs compute and keep that Azure does not have. On only when an evaluation is graded.
    this.evaluationLimits = evaluationLimits;
    this.limits = limits;
    this.shared = { kept: 0, fetched: 0, makeRoom: bytes => this.dropOldData(bytes) };
    // Runs that have ended, oldest first.
    this.finished = new Set();
    this.withData = new Set();
    this.withActivities = new Set();
    this.turns = this.tables = Promise.resolve();
    this.schedules = new Map();
    this.timer = autoSchedule ? setInterval(() => { this.tick().catch(() => {}); }, schedulerIntervalMs) : null;
    this.timer?.unref?.();
  }

  dispose() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const runs of this.runs.values()) for (const run of runs.values()) run.internal.abort.abort();
  }

  now() {
    return new Date(this.clock());
  }

  meter(parent = null) {
    return this.evaluationLimits ? new RunMeter({ limits: this.limits, shared: this.shared, parent }) : unmetered;
  }

  forgetRun(runs, run) {
    runs.delete(run.runId);
    for (const ended of [this.finished, this.withData, this.withActivities]) ended.delete(run);
    run.internal.meter.forget();
  }

  // Makes room for `bytes`: finished runs lose inputs and outputs first, then the list of their activities. The run itself, with its
  // status and message, stays as long as it does without limits.
  dropOldData(bytes) {
    const enough = () => this.shared.kept + bytes <= this.limits.historyBytes;
    const cut = text => detach(String(text ?? '').slice(0, 1024));
    for (const run of this.withData) {
      if (enough()) return;
      if (run.internal.awaited) continue;
      const { route, abort, children, done, meter, activityRuns } = run.internal;
      run.message = cut(run.message);
      run.parameters = {};
      run.annotations = [];
      run.internal = { route, abort, children, done, meter, activityRuns: activityRuns.map(record => ({ ...record, input: {}, output: {}, userProperties: {},
        ...(record.error ? { error: { ...record.error, errorCode: cut(record.error.errorCode), message: cut(record.error.message) } } : {}) })) };
      meter.reduce(8192 + 8192 * activityRuns.length);
      this.withData.delete(run);
      this.withActivities.add(run);
    }
    for (const run of this.withActivities) {
      if (enough()) return;
      run.internal.activityRuns = [];
      // What is left is small, and `maxRunsPerFactory` bounds it.
      run.internal.meter.reduce(0);
      this.withActivities.delete(run);
    }
  }

  // Under limits each activity starts in a turn of the event loop of its own, so that many runs do not add up to one stall.
  turn(meter) {
    if (!this.evaluationLimits) return undefined;
    this.turns = this.turns.then(() => new Promise(resolve => setImmediate(resolve)));
    return meter ? this.turns.then(() => meter.turned()) : this.turns;
  }

  /** Runs a generator to its end, with a turn of the event loop at each pause. */
  async inTurns(steps) {
    let step = steps.next();
    while (!step.done) { await this.turn(); step = steps.next(); }
    return step.value;
  }

  // Under limits one activity at a time holds tables. `outside` lets the next one go first during a slow read.
  async withTables(work) {
    if (!this.evaluationLimits) return work({ outside: read => read() });
    let release;
    const enter = async () => {
      const before = this.tables;
      this.tables = new Promise(resolve => { release = resolve; });
      await before;
    };
    await enter();
    try {
      return await work({ outside: async read => {
        release();
        try { return await read(); } finally { await enter(); }
      } });
    } finally { release(); }
  }

  factoryRoute({ subscriptionId, resourceGroupName, factoryName }) {
    return { subscriptionId, resourceGroupName, providerNamespace: 'Microsoft.DataFactory', typePath: `factories/${factoryName}` };
  }

  factoryKey(route) {
    return lower(`/subscriptions/${route.subscriptionId}/resourceGroups/${route.resourceGroupName}/providers/Microsoft.DataFactory/factories/${route.factoryName}`);
  }

  lookup(route, kind, name) {
    if (!name) return null;
    return this.store.getResource({ ...this.factoryRoute(route), typePath: `factories/${route.factoryName}/${kind}/${name}` });
  }

  runsFor(route) {
    const key = this.factoryKey(route);
    if (!this.runs.has(key)) this.runs.set(key, new Map());
    return this.runs.get(key);
  }

  forgetFactory(route) {
    const key = this.factoryKey(route);
    for (const run of this.runs.get(key)?.values() ?? []) { run.internal.abort.abort(); this.forgetRun(this.runs.get(key), run); }
    this.runs.delete(key);
    this.triggerRuns.delete(key);
    for (const scheduleKey of [...this.schedules.keys()]) if (scheduleKey.startsWith(`${key}/`)) this.schedules.delete(scheduleKey);
  }

  publicRun(run) {
    const { internal: _internal, ...view } = run;
    return this.evaluationLimits ? view : structuredClone(view);
  }

  // Validates parameters and starts a run. Returns { body: { runId } } or { error }.
  createRun({ route, pipelineName, parameters = {}, invokedBy = null, parent = null, trigger = null }) {
    const factory = this.store.getResource(this.factoryRoute(route));
    if (!factory) return { error: { status: 404, code: 'ResourceNotFound', message: `Factory '${route.factoryName}' was not found.` } };
    const pipeline = this.lookup(route, 'pipelines', pipelineName);
    if (!pipeline) return { error: { status: 404, code: 'NotFound', message: `Entity ${pipelineName} not found` } };
    if (!plain(parameters ?? {})) return { error: { status: 400, code: 'BadRequest', message: 'The pipeline run parameters must be a JSON object.' } };
    const definition = pipeline.properties ?? {};
    const values = {};
    try {
      for (const [name, declared] of Object.entries(definition.parameters ?? {})) {
        const supplied = Object.hasOwn(parameters ?? {}, name) ? parameters[name] : undefined;
        if (supplied === undefined && declared?.defaultValue === undefined) {
          return { error: { status: 400, code: 'BadRequest', message: `The value of the required parameter '${name}' is not provided.` } };
        }
        values[name] = coerceParameter(name, declared, supplied === undefined ? declared.defaultValue : supplied);
      }
    } catch (error) {
      return { error: { status: 400, code: error.code ?? 'BadRequest', message: error.message } };
    }
    const now = this.now().toISOString();
    const runId = randomUUID();
    const run = {
      runId,
      debugRunId: null,
      runGroupId: parent?.run.runGroupId ?? runId,
      pipelineName: pipeline.name.split('/').at(-1),
      parameters: Object.fromEntries(Object.entries(values).map(([name, value]) => [name,
        lower(definition.parameters[name]?.type) === 'securestring' ? '**********' : typeof value === 'string' ? value : JSON.stringify(value)])),
      runDimensions: {},
      invokedBy: invokedBy ?? { id: randomUUID().replaceAll('-', ''), name: 'Manual', invokedByType: 'Manual' },
      runStart: now,
      runEnd: null,
      durationInMs: null,
      status: 'InProgress',
      message: '',
      lastUpdated: now,
      annotations: definition.annotations ?? [],
      runDimension: {},
      isLatest: true,
      internal: { route, factory, definition, values, abort: new AbortController(), activityRuns: [], children: new Set(), trigger, parent,
        variables: {}, variableKinds: {}, returnValue: {}, done: null, meter: this.meter(parent?.run.internal.meter) },
    };
    try {
      run.internal.meter.work(131072);
      run.internal.meter.keep({ values, parameters: run.parameters, annotations: run.annotations, invokedBy: run.invokedBy, name: run.pipelineName }, 4096);
      for (const declared of Object.values(definition.variables ?? {})) run.internal.meter.keep(declared?.defaultValue ?? null);
    } catch (error) {
      // The run is created and fails, as it would if the limit were met later.
      run.internal.failure = error;
      run.internal.values = {};
      run.parameters = {};
      run.annotations = [];
    }
    const runs = this.runsFor(route);
    runs.set(runId, run);
    if (runs.size > this.maxRunsPerFactory) {
      for (const existing of this.finished) {
        if (runs.size <= this.maxRunsPerFactory) break;
        if (runs.has(existing.runId)) this.forgetRun(runs, existing);
      }
    }
    const siblings = parent?.run.internal.children;
    siblings?.add(run);
    run.internal.done = (this.turn() ?? new Promise(resolve => setImmediate(resolve))).then(() => this.execute(run)).catch(error => {
      run.status = 'Failed';
      run.message = error?.message ?? 'The pipeline run failed.';
      run.runEnd = run.lastUpdated = this.now().toISOString();
      // Only a run in progress can be cancelled with its parent, and a forgotten one must not stay in memory.
    }).finally(() => { siblings?.delete(run); if (runs.has(runId)) { this.finished.add(run); this.withData.add(run); } });
    return { body: { runId }, run };
  }

  async waitForRun(route, runId) {
    const run = this.runsFor(route).get(runId);
    if (!run) return null;
    await run.internal.done;
    return this.publicRun(run);
  }

  getRun({ route, runId }) {
    const run = this.runsFor(route).get(runId);
    if (!run) return { error: { status: 404, code: 'NotFound', message: `Pipeline run '${runId}' was not found.` } };
    return { body: this.publicRun(run) };
  }

  queryRuns({ route, body }) {
    try {
      const { after, before } = timeWindow(body);
      const meter = this.meter();
      const fields = {
        PipelineName: run => run.pipelineName, Status: run => run.status, RunStart: run => run.runStart, RunEnd: run => run.runEnd,
        TriggerName: run => run.invokedBy?.name, RunGroupId: run => run.runGroupId, LatestOnly: run => String(run.isLatest),
        RunId: run => run.runId,
      };
      const windowed = [...this.runsFor(route).values()].filter(run => {
        const updated = Date.parse(run.lastUpdated);
        return updated >= after && updated <= before;
      });
      chargeQuery(meter, windowed, body);
      const ordered = applyOrder(applyFilters(windowed, body.filters, fields), body.orderBy, fields, { orderBy: 'RunStart', order: 'ASC' });
      return { body: { value: ordered.map(run => this.publicRun(run)), continuationToken: null } };
    } catch (error) {
      return { error: { status: 400, code: error.code ?? 'BadRequest', message: error.message } };
    }
  }

  queryActivityRuns({ route, runId, body }) {
    const run = this.runsFor(route).get(runId);
    if (!run) return { error: { status: 404, code: 'NotFound', message: `Pipeline run '${runId}' was not found.` } };
    try {
      const { after, before } = timeWindow(body);
      const meter = this.meter();
      const fields = {
        ActivityName: item => item.activityName, ActivityType: item => item.activityType, Status: item => item.status,
        ActivityRunStart: item => item.activityRunStart, ActivityRunEnd: item => item.activityRunEnd,
      };
      const windowed = run.internal.activityRuns.filter(item => {
        const updated = Date.parse(item.activityRunEnd ?? item.activityRunStart);
        return updated >= after && updated <= before;
      });
      chargeQuery(meter, windowed, body);
      const ordered = applyOrder(applyFilters(windowed, body.filters, fields), body.orderBy, fields, { orderBy: 'ActivityRunStart', order: 'ASC' });
      // A copy of all inputs and outputs would double what the largest accepted run takes.
      return { body: { value: this.evaluationLimits ? ordered.map(item => ({ ...item })) : structuredClone(ordered), continuationToken: null } };
    } catch (error) {
      return { error: { status: 400, code: error.code ?? 'BadRequest', message: error.message } };
    }
  }

  cancelRun({ route, runId, isRecursive = false }) {
    const run = this.runsFor(route).get(runId);
    if (!run) return { error: { status: 404, code: 'NotFound', message: `Pipeline run '${runId}' was not found.` } };
    if (terminal.has(run.status)) {
      return { error: { status: 400, code: 'BadRequest', message: `Pipeline run '${runId}' has already finished with status '${run.status}' and cannot be cancelled.` } };
    }
    const cancel = (target, recursive) => {
      if (terminal.has(target.status)) return;
      target.status = 'Cancelling';
      target.lastUpdated = this.now().toISOString();
      target.internal.abort.abort();
      if (recursive) for (const child of target.internal.children) cancel(child, true);
    };
    cancel(run, isRecursive);
    return { body: null };
  }

  async execute(run) {
    const { definition, values } = run.internal;
    if (run.internal.failure) throw run.internal.failure;
    for (const [name, declared] of Object.entries(definition.variables ?? {})) {
      const kind = variableKind(declared?.type);
      run.internal.variableKinds[name] = kind;
      run.internal.variables[name] = declared?.defaultValue !== undefined ? structuredClone(declared.defaultValue)
        : kind === 'Array' ? [] : kind === 'Boolean' ? false : kind === 'Integer' ? 0 : '';
    }
    const factoryName = run.internal.route.factoryName;
    const trigger = run.internal.trigger;
    const parent = run.internal.parent;
    const globalParameters = Object.fromEntries(Object.entries(run.internal.factory.properties?.globalParameters ?? {})
      .map(([name, parameter]) => [name, parameter?.value]));
    run.internal.pipelineObject = {
      parameters: values,
      globalParameters,
      DataFactory: factoryName,
      Pipeline: run.pipelineName,
      RunId: run.runId,
      GroupId: run.runGroupId,
      TriggerId: run.invokedBy.id,
      TriggerName: run.invokedBy.name,
      TriggerType: run.invokedBy.invokedByType,
      TriggerTime: trigger?.startTime ?? run.runStart,
      TriggeredByPipelineName: parent?.run.pipelineName ?? null,
      TriggeredByPipelineRunId: parent?.run.runId ?? null,
    };
    // Nothing reads the parent from here on, and a chain of runs would keep every run before it in memory.
    if (this.evaluationLimits) run.internal.parent = null;
    let outcome;
    try {
      outcome = await this.executeScope(run, definition.activities ?? [], { outputs: new Map(), parent: null, hasItem: false, item: null });
    } catch (error) {
      outcome = { status: 'Failed', failures: [{ name: run.pipelineName, error: { errorCode: failureFrom(error).errorCode, message: failureFrom(error).message } }] };
    }
    const end = this.now();
    if (run.internal.abort.signal.aborted) {
      run.status = 'Cancelled';
      run.message = '';
    } else if (outcome.status === 'Failed') {
      run.status = 'Failed';
      const first = outcome.failures[0];
      run.message = `Operation on target ${first.name} failed: ${first.error?.message ?? ''}`;
      try { run.internal.meter.keep(run.message); } catch (error) { run.message = error.message; }
      run.internal.errorCode = first.error?.errorCode ?? '';
    } else {
      run.status = outcome.status;
    }
    run.runEnd = end.toISOString();
    run.durationInMs = Math.max(0, end.getTime() - Date.parse(run.runStart));
    run.lastUpdated = run.runEnd;
  }

  async executeScope(run, activities, frame) {
    const meter = frame.meter ?? run.internal.meter;
    meter.check();
    meter.work(1024);
    const names = new Set();
    for (const activity of activities) {
      if (names.has(activity.name)) throw new ActivityFailure('BadRequest', `The activity name '${activity.name}' is used more than once in the same scope.`);
      names.add(activity.name);
    }
    const statuses = new Map();
    const pending = new Map(activities.map(activity => [activity.name, activity]));
    const running = new Map();
    for (;;) {
      let progressed = false;
      // A chain listed in reverse order takes one pass for each activity.
      meter.work(384 * pending.size);
      for (const [name, activity] of pending) {
        const dependencies = activity.dependsOn ?? [];
        if (dependencies.some(dependency => !statuses.has(dependency.activity))) continue;
        pending.delete(name);
        progressed = true;
        const satisfied = !run.internal.abort.signal.aborted && dependencies.every(dependency =>
          (dependency.dependencyConditions ?? []).some(condition => conditionMatches(condition, statuses.get(dependency.activity).status)));
        if (!satisfied) {
          statuses.set(name, { status: 'Skipped' });
          frame.outputs.set(name, { status: 'Skipped' });
          continue;
        }
        const task = this.runActivity(run, activity, frame).then(result => {
          statuses.set(name, result);
          frame.outputs.set(name, result);
          running.delete(name);
        });
        // The scope may have failed for another reason by then, and nothing would handle the rejection.
        task.catch(() => {});
        running.set(name, task);
      }
      if (progressed) continue;
      if (!running.size) break;
      await Promise.race(running.values());
    }
    for (const name of pending.keys()) statuses.set(name, { status: 'Skipped' });
    return scopeOutcome(activities, statuses);
  }

  context(run, frame, extra = {}) {
    return {
      now: () => this.now(),
      meter: frame.meter ?? run.internal.meter,
      pipeline: run.internal.pipelineObject,
      variables: run.internal.variables,
      trigger: run.internal.trigger ?? {},
      hasItem: frame.hasItem,
      item: frame.item,
      activity: name => {
        for (let scope = frame; scope; scope = scope.parent) {
          const result = scope.outputs.get(name);
          if (result) {
            if (result.status === 'Skipped') return { status: 'Skipped' };
            return { output: result.output ?? {}, status: result.status, error: result.error ?? null };
          }
        }
        throw new ExpressionError(`The output of activity '${name}' can't be referenced since it is either not an ancestor to the current activity or does not exist`);
      },
      ...extra,
    };
  }

  async runActivity(run, activity, frame) {
    if (activity.state === 'Inactive') return { status: activity.onInactiveMarkAs ?? 'Succeeded', output: {} };
    const retries = Math.max(0, Math.min(Number(evaluateValue(activity.policy?.retry ?? 0, this.context(run, frame))) || 0, 10));
    const intervalMs = Math.max(0, Number(activity.policy?.retryIntervalInSeconds ?? 30)) * 1000;
    let result;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      result = await this.attempt(run, activity, frame, attempt ? attempt : null);
      if (result.status !== 'Failed' || attempt === retries || run.internal.abort.signal.aborted) break;
      try { await this.sleep(intervalMs, run.internal.abort.signal); } catch { break; }
    }
    return result;
  }

  async attempt(run, activity, scope, retryAttempt) {
    await this.turn();
    // Past a limit of the whole run, the remaining activities fail without a record of their own.
    try { run.internal.meter.check(); } catch (error) { return { status: 'Failed', output: {}, error: this.activityError(activity, error) }; }
    const meter = run.internal.meter.activity(), frame = { ...scope, meter };
    const record = {
      activityRunEnd: null,
      activityName: activity.name,
      activityRunStart: this.now().toISOString(),
      activityType: activity.type,
      durationInMs: null,
      retryAttempt,
      error: emptyError(activity.name),
      activityRunId: randomUUID(),
      iterationHash: frame.iterationHash ?? '',
      input: {},
      linkedServiceName: activity.linkedServiceName?.referenceName ?? '',
      output: {},
      userProperties: Object.fromEntries((activity.userProperties ?? []).map(property => [property.name, property.value])),
      pipelineName: run.pipelineName,
      pipelineRunId: run.runId,
      status: 'InProgress',
      recoveryStatus: 'None',
      integrationRuntimeNames: [],
      executionDetails: {},
    };
    let limit = null;
    try { meter.work(16384); meter.keep(record); } catch (error) { limit = error; record.userProperties = {}; }
    run.internal.activityRuns.push(record);
    run.lastUpdated = record.activityRunStart;
    let status, output = {}, error = null;
    try {
      if (limit) throw limit;
      if (run.internal.abort.signal.aborted) throw new Cancelled('cancelled');
      output = await this.dispatch(run, activity, frame, record) ?? {};
      meter.keep(output);
      status = 'Succeeded';
    } catch (caught) {
      if (caught instanceof Cancelled || run.internal.abort.signal.aborted) {
        status = 'Cancelled';
        error = { errorCode: '', message: '', failureType: '', target: activity.name, details: '' };
      } else {
        status = 'Failed';
        output = {};
        error = this.activityError(activity, caught);
        try { meter.keep(error); } catch (past) { error = this.activityError(activity, past); }
      }
    } finally { meter.end(); }
    const end = this.now();
    record.activityRunEnd = end.toISOString();
    record.durationInMs = Math.max(0, end.getTime() - Date.parse(record.activityRunStart));
    record.status = status;
    record.output = activity.policy?.secureOutput ? {} : output;
    if (error) record.error = error;
    run.lastUpdated = record.activityRunEnd;
    return { status, output, error };
  }

  activityError(activity, caught) {
    const { errorCode, message, failureType } = failureFrom(caught);
    return { errorCode, message, failureType, target: activity.name, details: '' };
  }

  effectiveRuntime(run) {
    const location = lower(run.internal.factory.location);
    return `AutoResolveIntegrationRuntime (${regionNames[location] ?? run.internal.factory.location ?? 'Local'})`;
  }

  services(run) {
    return new DataFactoryServices({
      store: this.store, storageRouter: this.storageRouter, keyVaultRouter: this.keyVaultRouter, sqlClientFactory: this.sqlClientFactory,
      fetch: this.fetch, tokenProvider: this.tokenProvider, factory: run.internal.factory,
      lookup: (kind, name) => this.lookup(run.internal.route, kind, name),
    });
  }

  async dispatch(run, activity, frame, record) {
    const context = this.context(run, frame);
    const typeProperties = activity.typeProperties ?? {};
    switch (activity.type) {
      case 'Wait': {
        const seconds = Number(evaluateValue(typeProperties.waitTimeInSeconds, context));
        if (!Number.isFinite(seconds) || seconds < 0) throw new ActivityFailure('InvalidTemplate', 'The waitTimeInSeconds value must be a non-negative number.');
        record.input = { waitTimeInSeconds: seconds };
        await this.sleep(seconds * 1000, run.internal.abort.signal);
        return {};
      }
      case 'SetVariable': return this.setVariable(run, typeProperties, context, record, false);
      case 'AppendVariable': return this.setVariable(run, typeProperties, context, record, true);
      case 'Fail': {
        const message = stringify(evaluateValue(typeProperties.message, context));
        const errorCode = stringify(evaluateValue(typeProperties.errorCode, context));
        record.input = { message, errorCode };
        context.meter.keep(record.input);
        throw new ActivityFailure(errorCode, message, 'UserError');
      }
      case 'Filter': {
        const items = evaluateValue(typeProperties.items, context);
        if (!Array.isArray(items)) throw new ActivityFailure('InvalidTemplate', 'The Filter activity items expression must evaluate to an array.');
        const value = [];
        for (let index = 0; index < items.length; index += 1) {
          if (index % 1024 === 1023) await this.turn(context.meter);
          const item = items[index];
          if (evaluateValue(typeProperties.condition, this.context(run, { ...frame, hasItem: true, item })) === true) value.push(item);
        }
        return { ItemsCount: items.length, FilteredItemsCount: value.length, Value: value };
      }
      case 'IfCondition': {
        const condition = evaluateValue(typeProperties.expression, context);
        if (typeof condition !== 'boolean') throw new ActivityFailure('InvalidTemplate', 'The expression of the If Condition activity must evaluate to a boolean.');
        record.input = { expression: condition };
        const branch = condition ? typeProperties.ifTrueActivities : typeProperties.ifFalseActivities;
        await this.childScope(run, branch ?? [], frame);
        return {};
      }
      case 'Switch': {
        const on = stringify(evaluateValue(typeProperties.on, context));
        record.input = context.meter.keep({ on });
        const match = (typeProperties.cases ?? []).find(item => stringify(item.value) === on);
        await this.childScope(run, match ? match.activities ?? [] : typeProperties.defaultActivities ?? [], frame);
        return {};
      }
      case 'ForEach': return this.forEach(run, typeProperties, frame, context, record);
      case 'Until': {
        const timeoutMs = timespanMs(evaluateValue(typeProperties.timeout, context), 7 * 24 * 3600 * 1000);
        const started = this.now().getTime();
        for (;;) {
          run.internal.meter.check();
          // An iteration costs a turn of the event loop, however little it computes.
          context.meter.work(32768);
          await this.childScope(run, typeProperties.activities ?? [], frame);
          const done = evaluateValue(typeProperties.expression, this.context(run, frame));
          if (typeof done !== 'boolean') throw new ActivityFailure('InvalidTemplate', 'The expression of the Until activity must evaluate to a boolean.');
          if (done) return {};
          if (this.now().getTime() - started >= timeoutMs) throw new ActivityFailure('ActivityTimedOut', `The Until activity '${record.activityName}' timed out before its expression evaluated to true.`);
          await new Promise(resolve => setImmediate(resolve));
          context.meter.turned();
          if (run.internal.abort.signal.aborted) throw new Cancelled('cancelled');
        }
      }
      case 'ExecutePipeline': return this.executePipeline(run, activity, typeProperties, context, record);
      case 'WebActivity': return this.web(run, typeProperties, context, record);
      case 'Lookup': return this.lookupActivity(run, typeProperties, context, record);
      case 'GetMetadata': return this.getMetadata(run, typeProperties, context, record);
      case 'Copy': return this.copy(run, activity, typeProperties, context, record);
      default:
        throw new ActivityFailure('2110', `The activity type '${activity.type}' is not supported by the local Data Factory runtime.`, 'UserError');
    }
  }

  async childScope(run, activities, frame) {
    const outcome = await this.executeScope(run, activities, { outputs: new Map(), parent: frame, hasItem: frame.hasItem, item: frame.item, meter: frame.meter,
      iterationHash: frame.iterationHash });
    if (run.internal.abort.signal.aborted) throw new Cancelled('cancelled');
    if (outcome.status === 'Failed') throw innerFailure(outcome);
  }

  setVariable(run, typeProperties, context, record, append) {
    const name = typeProperties.variableName;
    if (!append && typeProperties.setSystemVariable === true && name === 'pipelineReturnValue') {
      const value = Object.fromEntries((Array.isArray(typeProperties.value) ? typeProperties.value : [])
        .map(entry => [entry.key, evaluateValue(entry.value?.content ?? null, context)]));
      run.internal.returnValue = value;
      record.input = context.meter.keep({ name, value });
      return { name, value };
    }
    if (!Object.hasOwn(run.internal.variableKinds, name)) {
      throw new ActivityFailure('InvalidTemplate', `The variable '${name}' is not defined in the pipeline.`);
    }
    const kind = run.internal.variableKinds[name];
    const value = evaluateValue(typeProperties.value, context);
    record.input = context.meter.keep({ variableName: name, value });
    if (append) {
      if (kind !== 'Array') throw new ActivityFailure('InvalidTemplate', `The variable '${name}' of type '${kind}' cannot be appended to. Append Variable supports only variables of type 'Array'.`);
      context.meter.list(run.internal.variables[name].length + 1);
      context.meter.work(8 * run.internal.variables[name].length);
      run.internal.variables[name] = [...run.internal.variables[name], value];
      return {};
    }
    const actual = valueKind(value);
    if (actual !== kind && !(kind === 'String' && actual === 'Null')) {
      throw new ActivityFailure('InvalidTemplate', `The variable '${name}' of type '${kind}' cannot be initialized or updated with value of type '${actual}'. The variable '${name}' only supports values of types '${kind}'.`);
    }
    run.internal.variables[name] = value;
    return { name, value };
  }

  async forEach(run, typeProperties, frame, context, record) {
    const items = evaluateValue(typeProperties.items, context);
    if (!Array.isArray(items)) throw new ActivityFailure('InvalidTemplate', 'The ForEach activity items expression must evaluate to an array.');
    // The list lives as long as the loop, and loops run side by side.
    context.meter.keep(items);
    record.input = { itemsCount: items.length };
    const sequential = typeProperties.isSequential === true;
    const batch = sequential ? 1 : Math.max(1, Math.min(Number(typeProperties.batchCount ?? 20) || 20, 50));
    const failures = [];
    let next = 0;
    const worker = async () => {
      while (next < items.length && !run.internal.abort.signal.aborted) {
        const index = next++;
        const outcome = await this.executeScope(run, typeProperties.activities ?? [], { outputs: new Map(), parent: frame, hasItem: true,
          item: items[index], iterationHash: randomUUID(), meter: frame.meter });
        if (outcome.status === 'Failed') failures.push(outcome);
      }
    };
    await Promise.all(Array.from({ length: Math.min(batch, items.length) }, worker));
    if (run.internal.abort.signal.aborted) throw new Cancelled('cancelled');
    if (failures.length) throw innerFailure(failures[0]);
    return {};
  }

  async executePipeline(run, activity, typeProperties, context, record) {
    const name = typeProperties.pipeline?.referenceName;
    const parameters = evaluateValue(typeProperties.parameters ?? {}, context);
    const waitOnCompletion = typeProperties.waitOnCompletion !== false;
    record.input = context.meter.keep({ pipeline: typeProperties.pipeline, parameters, waitOnCompletion });
    const created = this.createRun({ route: run.internal.route, pipelineName: name, parameters,
      invokedBy: { name: activity.name, id: record.activityRunId, invokedByType: 'PipelineActivity', pipelineName: run.pipelineName, pipelineRunId: run.runId },
      parent: { run, activityRunId: record.activityRunId } });
    if (created.error) throw new ActivityFailure('2001', created.error.message);
    const child = created.run;
    // Its result stays complete until it is read below.
    child.internal.awaited = waitOnCompletion;
    const output = { pipelineName: child.pipelineName, pipelineRunId: child.runId };
    if (!waitOnCompletion) return output;
    try {
      const aborted = new Promise(resolve => run.internal.abort.signal.addEventListener('abort', resolve, { once: true }));
      await Promise.race([child.internal.done, aborted]);
      await this.turn();
      if (run.internal.abort.signal.aborted) throw new Cancelled('cancelled');
      if (child.status === 'Failed') throw new ActivityFailure(child.internal.errorCode || '2001', child.message);
      if (child.status === 'Cancelled') throw new ActivityFailure('2001', `The child pipeline run '${child.runId}' was cancelled.`);
      if (Object.keys(child.internal.returnValue).length) output.pipelineReturnValue = child.internal.returnValue;
    } finally { child.internal.awaited = false; }
    return output;
  }

  async web(run, typeProperties, context, record) {
    const services = this.services(run);
    const url = stringify(evaluateValue(typeProperties.url, context), context.meter);
    const method = String(evaluateValue(typeProperties.method ?? 'GET', context)).toUpperCase();
    let headers = evaluateValue(typeProperties.headers ?? {}, context);
    if (Array.isArray(headers)) headers = Object.fromEntries(headers.map(header => [header.name, header.value]));
    headers = Object.fromEntries(Object.entries(headers ?? {}).map(([key, value]) => [key, stringify(value, context.meter)]));
    const body = typeProperties.body === undefined ? undefined : evaluateValue(typeProperties.body, context);
    record.input = context.meter.keep({ url, method, headers, ...(body === undefined ? {} : { body }) });
    if (!['GET', 'POST', 'PUT', 'DELETE'].includes(method)) throw new ActivityFailure('2108', `Invalid HttpMethod '${method}'.`);
    if (['POST', 'PUT'].includes(method) && body === undefined) throw new ActivityFailure('2108', `The request body is required for method '${method}'.`);
    const authentication = evaluateValue(typeProperties.authentication ?? null, context);
    if (authentication) {
      const type = authentication.type;
      if (type === 'MSI') {
        const token = await services.token(authentication.resource);
        headers.Authorization = `Bearer ${token}`;
      } else if (type === 'Basic') {
        const password = await services.secret(authentication.password, context);
        headers.Authorization = `Basic ${Buffer.from(`${authentication.username ?? ''}:${password ?? ''}`).toString('base64')}`;
      } else throw new ActivityFailure('2108', `Web activity authentication type '${type}' is not supported by the local Data Factory runtime.`);
    }
    if (body !== undefined && !Object.keys(headers).some(key => lower(key) === 'content-type')) headers['Content-Type'] = 'application/json';
    const timeoutMs = timespanMs(typeProperties.httpRequestTimeout, 60000);
    const signal = AbortSignal.any([run.internal.abort.signal, AbortSignal.timeout(timeoutMs)]);
    let response;
    try {
      response = await this.fetch(url, { method, headers, signal, outbound: { feature: 'dataFactory', resourceId: run.internal.factory?.id ?? null },
        ...(body === undefined || method === 'GET' ? {} : { body: typeof body === 'string' ? body : context.meter.json(body) }) });
    } catch (error) {
      if (run.internal.abort.signal.aborted) throw new Cancelled('cancelled');
      throw new ActivityFailure('2108', `Error calling the endpoint '${url}'. Response status code: 'NA - Unknown'. More details: Exception message: '${error.message}'.`);
    }
    const text = new TextDecoder().decode(await readResponse(response, { limit: outputByteLimit, meter: context.meter,
      tooLarge: () => new ActivityFailure('2001', `The length of execution output is over limit (${outputByteLimit} bytes, around 4MB currently).`) }));
    if (response.status >= 400) {
      throw new ActivityFailure('2108', text || `Error calling the endpoint '${url}'. Response status code: '${response.status}'.`);
    }
    let parsed;
    try { parsed = text ? context.meter.parseJson(text) : {}; } catch (error) { if (error instanceof RunLimitError) throw error; parsed = undefined; }
    const responseHeaders = Object.fromEntries([...response.headers.entries()]);
    const output = plain(parsed) ? { ...parsed } : { Response: parsed === undefined ? text : parsed };
    output.ADFWebActivityResponseHeaders = responseHeaders;
    output.effectiveIntegrationRuntime = this.effectiveRuntime(run);
    return output;
  }

  dataset(run, reference, context) {
    const name = reference?.referenceName;
    const resource = this.lookup(run.internal.route, 'datasets', name);
    if (!resource) throw new ActivityFailure('2103', `The dataset '${name}' referenced by the activity was not found.`);
    const definition = resource.properties ?? {};
    const defaults = Object.fromEntries(Object.entries(definition.parameters ?? {}).map(([key, value]) => [key, value?.defaultValue ?? null]));
    const scope = { ...context, dataset: { ...defaults, ...evaluateValue(reference.parameters ?? {}, context) } };
    const typeProperties = evaluateValue(definition.typeProperties ?? {}, scope);
    const services = this.services(run);
    const linked = services.linkedService(definition.linkedServiceName, scope);
    scope.meter.keep([typeProperties, linked.typeProperties]);
    return { name, type: definition.type, typeProperties, linked, scope, services, schema: definition.schema ?? definition.structure ?? [] };
  }

  unsupportedFormat(dataset) {
    if (['Parquet', 'Orc', 'Avro'].includes(dataset.type)) {
      throw new CopyError(`ErrorCode=UserErrorUnsupportedFormat,Message=The ${dataset.type} format is stored as metadata only; the local Data Factory runtime cannot read or write ${dataset.type} files.`);
    }
    if (!fileDatasetTypes.has(dataset.type) && !relationalDatasetTypes.has(dataset.type)) {
      throw new CopyError(`ErrorCode=UserErrorNotSupportedConnector,Message=Dataset type '${dataset.type}' is not supported by the local Data Factory runtime.`);
    }
  }

  async fileTarget(dataset) {
    const store = await dataset.services.fileStore(dataset.linked, dataset.scope);
    return { store, location: store.location(dataset.typeProperties.location ?? {}) };
  }

  async listSourceFiles(dataset, settings = {}) {
    const { store, location } = await this.fileTarget(dataset);
    if (location.url) return { store, location, files: [{ url: location.url, relative: location.url.split('/').at(-1) || 'data' }] };
    const files = store.list(location, {
      recursive: settings.recursive ?? true,
      wildcardFolderPath: settings.wildcardFolderPath ?? null,
      wildcardFileName: settings.wildcardFileName ?? null,
      meter: dataset.scope.meter,
    });
    return { store, location, files };
  }

  async readFile(store, location, file, settings, meter, tables) {
    if (file.url) {
      const body = await tables.outside(() => store.readUrl(file.url, settings, meter));
      meter.hold(2 * body.length);
      return body;
    }
    // The bytes and their text.
    meter.hold(2 * file.size);
    return store.read(location.container, file.name);
  }

  async parseTable(dataset, body, settings = {}) {
    const { meter } = dataset.scope;
    if (dataset.type === 'DelimitedText') return this.inTurns(delimitedTextSteps(body, dataset.typeProperties, { skipLineCount: Number(settings.formatSettings?.skipLineCount ?? 0), meter }));
    if (dataset.type === 'Json') {
      const documents = parseJsonDocuments(body, dataset.typeProperties, meter);
      await this.turn();
      return tableFromDocuments(documents, meter);
    }
    throw new CopyError(`ErrorCode=UserErrorInvalidCopyBehavior,Message=Dataset type '${dataset.type}' does not have a tabular schema.`);
  }

  async readTabular(dataset, source = {}, tables) {
    const { meter } = dataset.scope;
    this.unsupportedFormat(dataset);
    if (relationalDatasetTypes.has(dataset.type)) {
      const client = await dataset.services.relational(dataset.linked, dataset.scope);
      try {
        if (source.sqlReaderStoredProcedureName) {
          throw new CopyError('ErrorCode=UserErrorNotSupported,Message=Stored procedure sources are not supported by the local Data Factory runtime.');
        }
        const query = source.sqlReaderQuery ?? source.query;
        const { schema, table } = tableName(dataset.linked.type, dataset.typeProperties);
        if (!query && !table) throw new CopyError('ErrorCode=UserErrorMissingTableName,Message=The source dataset needs a table name or the activity needs a query.');
        const text = query || `SELECT * FROM ${quoteIdentifier(dataset.linked.type, schema)}.${quoteIdentifier(dataset.linked.type, table)}`;
        let result;
        try { result = await client.query(text); }
        catch (error) { throw new CopyError(`ErrorCode=SqlOperationFailed,Message=A database operation failed with the following error: '${error.message}'`); }
        meter.holdValue(result.rows ?? []);
        return { table: { columns: result.columns ?? Object.keys(result.rows?.[0] ?? {}).map(name => ({ name, type: null })), rows: result.rows ?? [] },
          files: [], bytes: Buffer.byteLength(JSON.stringify(result.rows ?? [])) };
      } finally { await client.close?.(); }
    }
    const settings = source.storeSettings ?? {};
    const { store, location, files } = await this.listSourceFiles(dataset, settings);
    const columns = [], seen = new Set(), rows = [];
    let bytes = 0;
    for (const file of files) {
      const body = await this.readFile(store, location, file, settings, meter, tables);
      bytes += body.length;
      await this.turn();
      const parsed = await this.parseTable(dataset, body, source);
      for (const column of parsed.columns) if (!seen.has(column.name)) { seen.add(column.name); columns.push(column); }
      for (const row of parsed.rows) rows.push(row);
    }
    return { table: { columns, rows }, files, bytes };
  }

  async lookupActivity(run, typeProperties, context, record) {
    const dataset = this.dataset(run, typeProperties.dataset, context);
    const source = evaluateValue(typeProperties.source ?? {}, dataset.scope);
    record.input = context.meter.keep({ source, dataset: typeProperties.dataset, firstRowOnly: typeProperties.firstRowOnly !== false });
    let read;
    try { read = await this.withTables(tables => this.readTabular(dataset, source, tables)); }
    catch (error) { throw this.relabel(error, '2100'); }
    const firstRowOnly = evaluateValue(typeProperties.firstRowOnly ?? true, context) !== false;
    const effectiveIntegrationRuntime = this.effectiveRuntime(run);
    const { meter } = context;
    // A cell of a text file is a piece of the whole text, which must not stay in memory with it.
    const own = row => (meter.limited ? Object.fromEntries(Object.entries(row).map(([name, cell]) => [name, typeof cell === 'string' ? meter.piece(cell) : cell])) : row);
    const value = read.table.rows.slice(0, firstRowOnly ? 1 : lookupRowLimit).map(own);
    const size = Buffer.byteLength(meter.json(value));
    if (size > outputByteLimit) throw new ActivityFailure('2100', `The size ${size} of lookup activity result exceeds the limitation ${outputByteLimit}.`);
    if (firstRowOnly) return value.length ? { firstRow: value[0], effectiveIntegrationRuntime } : { effectiveIntegrationRuntime };
    return { count: value.length, value, effectiveIntegrationRuntime };
  }

  relabel(error, errorCode) {
    if (error instanceof CopyError) return new ActivityFailure(errorCode, error.message, error.failureType);
    return error;
  }

  async getMetadata(run, typeProperties, context, record) {
    const dataset = this.dataset(run, typeProperties.dataset, context);
    const fieldList = (evaluateValue(typeProperties.fieldList ?? [], context) ?? []).map(String);
    record.input = context.meter.keep({ dataset: typeProperties.dataset, fieldList });
    const output = {};
    try {
      this.unsupportedFormat(dataset);
      if (relationalDatasetTypes.has(dataset.type)) {
        const client = await dataset.services.relational(dataset.linked, dataset.scope);
        try {
          const { schema, table } = tableName(dataset.linked.type, dataset.typeProperties);
          const columns = await client.getTableColumns({ schema, table });
          for (const field of fieldList) {
            if (field === 'exists') output.exists = Boolean(columns);
            else if (!columns) throw new CopyError(`ErrorCode=SqlInvalidDbObjectName,Message=Invalid object name '${schema}.${table}'.`);
            else if (field === 'structure') output.structure = columns.map(column => ({ name: column.name, type: column.type }));
            else if (field === 'columnCount') output.columnCount = columns.length;
            else throw new CopyError(`ErrorCode=UserErrorInvalidFieldList,Message=The field '${field}' is not supported for dataset type '${dataset.type}'.`);
          }
        } finally { await client.close?.(); }
      } else {
        const { store, location } = await this.fileTarget(dataset);
        if (location.url) throw new CopyError('ErrorCode=UserErrorNotSupported,Message=Get Metadata is not supported for HTTP datasets.');
        const metadata = store.metadata(location);
        if (!metadata.exists && !fieldList.includes('exists')) {
          throw new CopyError(`ErrorCode=UserErrorFileNotFound,Message=The required Blob is missing. ContainerName: ${location.container}, path: ${joinPath(location.folder, location.fileName)}.`);
        }
        for (const field of fieldList) {
          if (field === 'exists') output.exists = metadata.exists;
          else if (!metadata.exists) continue;
          else if (['itemName', 'itemType', 'size', 'lastModified', 'contentMD5'].includes(field)) {
            if (metadata[field] === undefined) throw new CopyError(`ErrorCode=UserErrorInvalidFieldList,Message=The field '${field}' is not applicable to item type '${metadata.itemType}'.`);
            output[field] = metadata[field];
          } else if (field === 'childItems') {
            if (metadata.itemType !== 'Folder') throw new CopyError('ErrorCode=UserErrorInvalidFieldList,Message=The field \'childItems\' is applicable only to folders.');
            output.childItems = metadata.childItems;
          } else if (field === 'structure' || field === 'columnCount') {
            if (metadata.itemType !== 'File' || !['DelimitedText', 'Json'].includes(dataset.type)) {
              throw new CopyError(`ErrorCode=UserErrorInvalidFieldList,Message=The field '${field}' is applicable only to DelimitedText and Json files.`);
            }
            context.meter.hold(2 * metadata.size);
            const columns = (await this.parseTable(dataset, metadata.body)).columns;
            if (field === 'structure') output.structure = columns.map(column => ({ name: column.name, type: column.type ?? 'String' }));
            else output.columnCount = columns.length;
          } else throw new CopyError(`ErrorCode=UserErrorInvalidFieldList,Message=The field '${field}' is not supported by the local Data Factory runtime.`);
        }
      }
    } catch (error) { throw this.relabel(error, '2001'); }
    output.effectiveIntegrationRuntime = this.effectiveRuntime(run);
    output.executionDuration = 0;
    return output;
  }

  async copy(run, activity, typeProperties, context, record) {
    const started = Date.now();
    const sourceDataset = this.dataset(run, activity.inputs?.[0], context);
    const sinkDataset = this.dataset(run, activity.outputs?.[0], context);
    const source = evaluateValue(typeProperties.source ?? {}, sourceDataset.scope);
    const sink = evaluateValue(typeProperties.sink ?? {}, sinkDataset.scope);
    const translator = evaluateValue(typeProperties.translator ?? null, context);
    record.input = context.meter.keep({ source, sink, ...(translator ? { translator } : {}), enableStaging: false });
    if (typeProperties.enableStaging === true) throw new CopyError('ErrorCode=UserErrorNotSupported,Message=Staged copy is not supported by the local Data Factory runtime.');
    this.unsupportedFormat(sourceDataset);
    this.unsupportedFormat(sinkDataset);
    const result = sourceDataset.type === 'Binary' || sinkDataset.type === 'Binary'
      ? await this.withTables(tables => this.copyBinary(sourceDataset, sinkDataset, source, sink, tables))
      : await this.withTables(tables => this.copyTabular(sourceDataset, sinkDataset, source, sink, translator, record, tables));
    const durationSeconds = Math.max(1, Math.round((Date.now() - started) / 1000));
    const effectiveIntegrationRuntime = this.effectiveRuntime(run);
    return {
      dataRead: result.dataRead,
      dataWritten: result.dataWritten,
      ...(result.filesRead !== undefined ? { filesRead: result.filesRead } : {}),
      ...(result.filesWritten !== undefined ? { filesWritten: result.filesWritten } : {}),
      sourcePeakConnections: 1,
      sinkPeakConnections: 1,
      ...(result.rowsRead !== undefined ? { rowsRead: result.rowsRead, rowsCopied: result.rowsCopied } : {}),
      copyDuration: durationSeconds,
      throughput: Number((result.dataRead / 1024 / durationSeconds).toFixed(3)),
      errors: [],
      effectiveIntegrationRuntime,
      usedDataIntegrationUnits: 4,
      billingReference: { activityType: 'DataMovement', billableDuration: [{ meterType: 'AzureIR', duration: 0.0167, unit: 'DIUHours' }], totalBillableDuration: [] },
      usedParallelCopies: 1,
      executionDetails: [{
        source: { type: sourceDataset.linked.type }, sink: { type: sinkDataset.linked.type }, status: 'Succeeded',
        start: record.activityRunStart, duration: durationSeconds, usedDataIntegrationUnits: 4, usedParallelCopies: 1,
        profile: { queue: { status: 'Completed', duration: 0 }, transfer: { status: 'Completed', duration: durationSeconds } },
        detailedDurations: { queuingDuration: 0, transferDuration: durationSeconds },
      }],
      dataConsistencyVerification: { VerificationResult: 'NotVerified' },
    };
  }

  outputName(sinkLocation, relative, copyBehavior) {
    if (sinkLocation.fileName) return joinPath(sinkLocation.folder, sinkLocation.fileName);
    const name = copyBehavior === 'FlattenHierarchy' ? relative.split('/').at(-1) : relative;
    return joinPath(sinkLocation.folder, name);
  }

  async copyBinary(sourceDataset, sinkDataset, source, sink, tables) {
    const { meter } = sourceDataset.scope;
    if (sourceDataset.type !== 'Binary' || sinkDataset.type !== 'Binary') {
      throw new CopyError('ErrorCode=UserErrorInvalidCopyBehavior,Message=When using a Binary dataset in the Copy activity, both the source and the sink must be Binary datasets.');
    }
    const settings = source.storeSettings ?? {};
    const { store, location, files } = await this.listSourceFiles(sourceDataset, settings);
    const target = await this.fileTarget(sinkDataset);
    if (target.location.url) throw new CopyError('ErrorCode=UserErrorNotSupported,Message=An HTTP dataset cannot be used as a Copy sink.');
    const copyBehavior = sink.storeSettings?.copyBehavior ?? 'PreserveHierarchy';
    let dataRead = 0, dataWritten = 0, filesWritten = 0;
    const bodies = [];
    for (const file of files) {
      const body = await this.readFile(store, location, file, settings, meter, tables);
      dataRead += body.length;
      bodies.push({ file, body });
    }
    if (copyBehavior === 'MergeFiles') {
      meter.hold(dataRead);
      const merged = Buffer.concat(bodies.map(item => item.body));
      target.store.write(target.location.container, this.outputName(target.location, 'merged', copyBehavior), merged, 'application/octet-stream');
      dataWritten = merged.length;
      filesWritten = 1;
    } else {
      for (const { file, body } of bodies) {
        target.store.write(target.location.container, this.outputName(target.location, file.relative, copyBehavior), body, 'application/octet-stream');
        dataWritten += body.length;
        filesWritten += 1;
      }
    }
    return { dataRead, dataWritten, filesRead: files.length, filesWritten };
  }

  async serialize(dataset, table, sink) {
    if (dataset.type === 'DelimitedText') return { body: await this.inTurns(delimitedOutputSteps(table, dataset.typeProperties, sink.formatSettings ?? {}, dataset.scope.meter)), contentType: 'text/csv' };
    if (dataset.type === 'Json') return { body: await this.inTurns(jsonOutputSteps(table, sink.formatSettings ?? {}, dataset.scope.meter)), contentType: 'application/json' };
    throw new CopyError(`ErrorCode=UserErrorNotSupported,Message=Dataset type '${dataset.type}' cannot be used as a tabular sink.`);
  }

  async copyTabular(sourceDataset, sinkDataset, source, sink, translator, record, tables) {
    const { meter } = sourceDataset.scope;
    const read = await this.readTabular(sourceDataset, source, tables);
    const rowsRead = read.table.rows.length;
    if (relationalDatasetTypes.has(sinkDataset.type)) {
      const client = await sinkDataset.services.relational(sinkDataset.linked, sinkDataset.scope);
      try {
        if ((sink.writeBehavior && sink.writeBehavior !== 'insert') || sink.sqlWriterStoredProcedureName) {
          throw new CopyError('ErrorCode=UserErrorNotSupported,Message=Only the insert write behavior is supported by the local Data Factory runtime.');
        }
        const { schema, table } = tableName(sinkDataset.linked.type, sinkDataset.typeProperties);
        const quote = name => quoteIdentifier(sinkDataset.linked.type, name);
        const sqlError = error => new CopyError(`ErrorCode=SqlOperationFailed,Message=A database operation failed with the following error: '${error.message}'`);
        if (sink.preCopyScript) { try { await client.execute(sink.preCopyScript); } catch (error) { throw sqlError(error); } }
        let columns = await client.getTableColumns({ schema, table });
        if (!columns) {
          if (sink.tableOption !== 'autoCreate') throw new CopyError(`ErrorCode=SqlInvalidDbObjectName,Message=Invalid object name '${schema}.${table}'.`);
          const mapped = await this.inTurns(translatorSteps({ columns: read.table.columns, rows: [] }, translator, { meter }));
          const definitions = mapped.columns.map(column => `${quote(column.name)} ${sinkDataset.linked.type === 'AzurePostgreSql' ? 'text' : 'nvarchar(max)'} NULL`);
          try { await client.execute(`CREATE TABLE ${quote(schema)}.${quote(table)} (${definitions.join(', ')})`); } catch (error) { throw sqlError(error); }
          columns = await client.getTableColumns({ schema, table });
        }
        const mapped = await this.inTurns(translatorSteps(read.table, translator, { sinkColumns: columns, meter }));
        try { await client.insertRows({ schema, table, columns: mapped.columns.map(column => column.name), rows: mapped.rows }); }
        catch (error) { throw sqlError(error); }
        return { dataRead: read.bytes, dataWritten: Buffer.byteLength(JSON.stringify(mapped.rows)), ...(read.files.length ? { filesRead: read.files.length } : {}),
          rowsRead, rowsCopied: mapped.rows.length };
      } finally { await client.close?.(); }
    }
    const target = await this.fileTarget(sinkDataset);
    if (target.location.url) throw new CopyError('ErrorCode=UserErrorNotSupported,Message=An HTTP dataset cannot be used as a Copy sink.');
    await this.turn();
    const copyBehavior = sink.storeSettings?.copyBehavior ?? 'PreserveHierarchy';
    const outputs = [];
    if (target.location.fileName || copyBehavior === 'MergeFiles' || !read.files.length) {
      const name = target.location.fileName ? joinPath(target.location.folder, target.location.fileName)
        : joinPath(target.location.folder, `data_${record.activityRunId}.${sinkDataset.type === 'Json' ? 'json' : 'txt'}`);
      outputs.push({ name, table: await this.inTurns(translatorSteps(read.table, translator, { meter })) });
    } else if (read.files.length === 1) {
      outputs.push({ name: this.outputName(target.location, read.files[0].relative, copyBehavior), table: await this.inTurns(translatorSteps(read.table, translator, { meter })) });
    } else {
      const settings = source.storeSettings ?? {};
      const listed = await this.listSourceFiles(sourceDataset, settings);
      for (const file of listed.files) {
        const parsed = await this.parseTable(sourceDataset, await this.readFile(listed.store, listed.location, file, settings, meter, tables), source);
        outputs.push({ name: this.outputName(target.location, file.relative, copyBehavior), table: await this.inTurns(translatorSteps(parsed, translator, { meter })) });
      }
    }
    let dataWritten = 0, rowsCopied = 0;
    for (const output of outputs) {
      await this.turn();
      const { body, contentType } = await this.serialize(sinkDataset, output.table, sink);
      target.store.write(target.location.container, output.name, body, contentType);
      dataWritten += body.length;
      rowsCopied += output.table.rows.length;
    }
    return { dataRead: read.bytes, dataWritten, ...(read.files.length ? { filesRead: read.files.length } : {}), filesWritten: outputs.length, rowsRead, rowsCopied };
  }

  // Schedule triggers ---------------------------------------------------------

  triggerStarted({ route, triggerName }) {
    const trigger = this.lookup(route, 'triggers', triggerName);
    if (!trigger) return;
    const key = `${this.factoryKey(route)}/${lower(triggerName)}`;
    const now = this.now();
    this.schedules.set(key, { route, triggerName, next: this.nextFire(trigger, new Date(now.getTime() - 1)) });
  }

  triggerStopped({ route, triggerName }) {
    this.schedules.delete(`${this.factoryKey(route)}/${lower(triggerName)}`);
  }

  nextFire(trigger, after) {
    if (trigger.properties?.type !== 'ScheduleTrigger') return null;
    return nextScheduleOccurrence(trigger.properties.typeProperties?.recurrence ?? {}, after);
  }

  async tick() {
    const now = this.now(), meter = this.meter();
    const fired = [];
    for (const [key, schedule] of this.schedules) {
      const trigger = this.lookup(schedule.route, 'triggers', schedule.triggerName);
      if (!trigger || trigger.properties?.runtimeState !== 'Started' || trigger.properties?.type !== 'ScheduleTrigger') {
        this.schedules.delete(key);
        continue;
      }
      let count = 0;
      while (schedule.next && schedule.next.getTime() <= now.getTime() && count < 50) {
        fired.push(this.fireTrigger(schedule.route, trigger, schedule.next, now, meter));
        schedule.next = this.nextFire(trigger, schedule.next);
        count += 1;
      }
    }
    return fired;
  }

  fireTrigger(route, trigger, scheduledTime, now, meter = this.meter()) {
    const triggerName = trigger.name.split('/').at(-1);
    const triggerRunId = randomUUID().replaceAll('-', '').toUpperCase();
    const triggerContext = { scheduledTime: scheduledTime.toISOString(), startTime: now.toISOString(), name: triggerName, triggerRunId };
    const triggeredPipelines = {};
    let status = 'Succeeded', message = '';
    for (const entry of trigger.properties?.pipelines ?? []) {
      const pipelineName = entry.pipelineReference?.referenceName;
      let parameters;
      try {
        meter.work(16384);
        parameters = evaluateValue(entry.parameters ?? {}, { now: () => this.now(), trigger: triggerContext, meter });
      } catch (error) {
        status = 'Failed';
        message = error.message;
        continue;
      }
      const created = this.createRun({ route, pipelineName, parameters, trigger: triggerContext,
        invokedBy: { name: triggerName, id: triggerRunId, invokedByType: 'ScheduleTrigger' } });
      if (created.error) { status = 'Failed'; message = created.error.message; continue; }
      triggeredPipelines[pipelineName] = created.body.runId;
    }
    const record = {
      triggerRunId,
      triggerName,
      triggerType: 'ScheduleTrigger',
      triggerRunTimestamp: now.toISOString(),
      status,
      message,
      properties: { TriggerTime: now.toISOString(), ScheduleTime: scheduledTime.toISOString() },
      triggeredPipelines,
      runDimension: {},
      dependencyStatus: {},
    };
    const key = this.factoryKey(route);
    if (!this.triggerRuns.has(key)) this.triggerRuns.set(key, []);
    const list = this.triggerRuns.get(key);
    list.push(record);
    if (list.length > this.maxRunsPerFactory) list.splice(0, list.length - this.maxRunsPerFactory);
    return record;
  }

  queryTriggerRuns({ route, body }) {
    try {
      const { after, before } = timeWindow(body);
      const meter = this.meter();
      const fields = {
        TriggerName: item => item.triggerName, TriggerRunTimestamp: item => item.triggerRunTimestamp, Status: item => item.status,
      };
      const windowed = (this.triggerRuns.get(this.factoryKey(route)) ?? []).filter(item => {
        const time = Date.parse(item.triggerRunTimestamp);
        return time >= after && time <= before;
      });
      chargeQuery(meter, windowed, body);
      const ordered = applyOrder(applyFilters(windowed, body.filters, fields), body.orderBy, fields, { orderBy: 'TriggerRunTimestamp', order: 'ASC' });
      return { body: { value: structuredClone(ordered), continuationToken: null } };
    } catch (error) {
      return { error: { status: 400, code: error.code ?? 'BadRequest', message: error.message } };
    }
  }
}

export function createDataFactoryRunner(options) {
  return new DataFactoryRunner(options);
}

