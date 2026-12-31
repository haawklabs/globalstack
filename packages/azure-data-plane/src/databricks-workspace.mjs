import { createHash, randomBytes, randomInt } from 'node:crypto';
import { createServer } from 'node:http';
import { forwardedHost, withHostAllowlist, hostnameFromHeader } from '../../core/src/host-allowlist.mjs';
import { createWorkloadClaimsVerifier } from './workload-token-auth.mjs';
import { createDatabricksRunExecutor } from './databricks-run-executor.mjs';
import { parseBoundedJson } from '../../core/src/json-limits.mjs';

// The AzureDatabricks first-party application; Entra tokens for the workspace API carry it as the audience.
export const databricksResourceAppId = '2ff814a6-3304-4ab8-85cb-cd0e6f879c1d';
const workspaceAccessRoles = new Set(['8e3af657-a8ff-443c-a75c-2fe8c4bcb635', 'b24988ac-6180-42a0-ab88-20f7382dd24c']);
const maxBodyBytes = 16 * 1024 * 1024;
const megabyte = 1024 * 1024;
const lower = value => String(value ?? '').toLowerCase();
const clone = value => value === undefined ? undefined : structuredClone(value);
const supportedTaskTypes = ['notebook_task', 'spark_python_task', 'python_wheel_task'];
const unsupportedTaskTypes = ['spark_jar_task', 'spark_submit_task', 'pipeline_task', 'sql_task', 'dbt_task', 'run_job_task',
  'condition_task', 'for_each_task', 'clean_rooms_notebook_task', 'dashboard_task', 'power_bi_task', 'gen_ai_compute_task'];
const activeStates = new Set(['QUEUED', 'PENDING', 'RUNNING', 'TERMINATING']);
const notebookHeaders = { PYTHON: '# Databricks notebook source', R: '# Databricks notebook source', SQL: '-- Databricks notebook source', SCALA: '// Databricks notebook source' };
const languageExtensions = { PYTHON: 'py', SQL: 'sql', SCALA: 'scala', R: 'r' };
const extensionLanguages = { py: 'PYTHON', sql: 'SQL', scala: 'SCALA', r: 'R' };

export class DatabricksApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const invalid = message => new DatabricksApiError(400, 'INVALID_PARAMETER_VALUE', message);
const missing = message => new DatabricksApiError(404, 'RESOURCE_DOES_NOT_EXIST', message);
const duplicate = message => new DatabricksApiError(400, 'RESOURCE_ALREADY_EXISTS', message);
const invalidState = message => new DatabricksApiError(400, 'INVALID_STATE', message);
const titleCase = value => value.charAt(0) + value.slice(1).toLowerCase();

function sendJson(res, status, body) {
  const payload = JSON.stringify(body ?? {});
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

async function readJson(req) {
  if (Number(req.headers['content-length']) > maxBodyBytes) throw new DatabricksApiError(413, 'REQUEST_LIMIT_EXCEEDED', 'The request body exceeds 16 MB.');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBodyBytes) throw new DatabricksApiError(413, 'REQUEST_LIMIT_EXCEEDED', 'The request body exceeds 16 MB.');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    const value = parseBoundedJson(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
    return value;
  } catch {
    throw new DatabricksApiError(400, 'MALFORMED_REQUEST', 'Invalid JSON given in the body of the request - expected a map');
  }
}

function requiredString(value, field) {
  if (typeof value !== 'string' || !value) throw invalid(`Missing required field: ${field}`);
  return value;
}

function integer(value, field, { required = true, min = 0 } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw invalid(`Missing required field: ${field}`);
    return undefined;
  }
  const number = typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number < min) throw invalid(`Invalid value for field ${field}: ${value}`);
  return number;
}

function bool(value) {
  return value === true || value === 'true';
}

function decodeBase64(value, field) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(value.replace(/\s/g, ''))) throw invalid(`${field} must be base64 encoded.`);
  return Buffer.from(value, 'base64');
}

function splitPath(path) {
  return path === '/' ? [] : path.slice(1).split('/');
}

function parentOf(path) {
  const index = path.lastIndexOf('/');
  return index <= 0 ? '/' : path.slice(0, index);
}

function normalizeAbsolute(value, field, prefix) {
  let path = requiredString(value, field);
  if (prefix && path.startsWith(`${prefix}/`)) path = path.slice(prefix.length);
  if (!path.startsWith('/')) throw invalid(`Path must be absolute: ${value}`);
  path = path.replace(/\/+/g, '/');
  if (path.length > 1) path = path.replace(/\/$/, '');
  if (splitPath(path).some(part => part === '.' || part === '..')) throw invalid(`Invalid path: ${value}`);
  return path;
}

function clusterId(time) {
  const date = new Date(time), pad = value => String(value).padStart(2, '0');
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return `${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}-`
    + Array.from({ length: 8 }, () => alphabet[randomInt(alphabet.length)]).join('');
}

function validateClusterSpec(spec, field = '') {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw invalid(`Missing required field: ${field || 'cluster spec'}`);
  requiredString(spec.spark_version, `${field}spark_version`);
  if (!spec.instance_pool_id) requiredString(spec.node_type_id, `${field}node_type_id`);
  if (spec.autoscale !== undefined) {
    const min = integer(spec.autoscale?.min_workers, `${field}autoscale.min_workers`);
    const max = integer(spec.autoscale?.max_workers, `${field}autoscale.max_workers`);
    if (min > max) throw invalid('The minimum number of workers must not exceed the maximum number of workers.');
  } else {
    integer(spec.num_workers ?? 0, `${field}num_workers`);
  }
  const minutes = integer(spec.autotermination_minutes, `${field}autotermination_minutes`, { required: false });
  if (minutes !== undefined && minutes !== 0 && (minutes < 10 || minutes > 10000)) {
    throw invalid('Automatic termination minutes must be 0 or between 10 and 10000.');
  }
}

function parseNotebookCells(source, path) {
  const text = source.replace(/\r\n/g, '\n');
  const body = text.startsWith(notebookHeaders.PYTHON) ? text.slice(notebookHeaders.PYTHON.length) : text;
  const cells = body.split(/\n# COMMAND -{10}\n?/);
  const python = [];
  for (const cell of cells) {
    const lines = cell.split('\n');
    const magic = lines.filter(line => line.trim()).every(line => /^# MAGIC( |$)/.test(line)) && lines.some(line => line.trim());
    if (!magic) { python.push(cell); continue; }
    const content = lines.filter(line => line.trim()).map(line => line.replace(/^# MAGIC ?/, ''));
    const command = /^%(\w+)/.exec(content[0] ?? '')?.[1];
    if (command === 'md') continue;
    if (command === 'python') { python.push(content.slice(1).join('\n')); continue; }
    throw new Error(`Notebook ${path} contains a %${command ?? 'magic'} cell. GlobalStack executes Python cells only.`);
  }
  return python.join('\n\n');
}

function substitute(value, context) {
  return String(value).replace(/\{\{\s*([\w.]+)\s*\}\}/g, (match, name) => {
    if (name.startsWith('job.parameters.')) return context.jobParameters[name.slice('job.parameters.'.length)] ?? match;
    const known = { 'job.id': context.jobId, 'job.run_id': context.runId, 'task.name': context.taskKey, 'task.run_id': context.taskRunId,
      job_id: context.jobId, run_id: context.taskRunId, parent_run_id: context.runId, task_key: context.taskKey };
    return known[name] === undefined || known[name] === null ? match : String(known[name]);
  });
}

function stringMap(value, field) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw invalid(`${field} must be a map of strings.`);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, String(item)]));
}

function newWorkspaceState(resource, time) {
  const directory = (path, id) => [path, { object_type: 'DIRECTORY', path, object_id: id, created_at: time, modified_at: time }];
  return {
    resource,
    tokens: new Map(),
    clusters: new Map(),
    jobs: new Map(),
    runs: new Map(),
    outputs: new Map(),
    controllers: new Map(),
    idempotency: new Map(),
    nextId: 100 + randomInt(900),
    dbfs: new Map([['/', { is_dir: true, modification_time: time }]]),
    dbfsBytes: 0,
    dbfsHandles: new Map(),
    objects: new Map([directory('/', 0), directory('/Users', 1), directory('/Shared', 2)]),
    objectBytes: 0,
    scopes: new Map(),
  };
}

/**
 * Azure Databricks workspace REST subset for workspaces deployed through ARM, routed by workspace host.
 * now is injectable so cluster state transitions can be tested without waiting.
 */
export function createDatabricksWorkspaceService({ store, trusts = [], now = () => Date.now(), runTask = createDatabricksRunExecutor(),
  clusterStartupMs = 30000, defaultTimeoutSeconds = 3600, maxDbfsBytes = 256 * megabyte, maxWorkspaceBytes = 64 * megabyte } = {}) {
  const verify = createWorkloadClaimsVerifier({ trusts, audiences: [databricksResourceAppId] });
  const states = new Map();
  const pending = new Set();

  function workspaceForHost(host) {
    const name = hostnameFromHeader(host);
    if (!name.endsWith('.azuredatabricks.net')) return null;
    for (const resource of store.resources.values()) {
      if (lower(resource.type) === 'microsoft.databricks/workspaces' && lower(resource.properties?.workspaceUrl) === name) return resource;
    }
    return null;
  }

  function stateFor(resource) {
    const key = `${lower(resource.id)}|${resource.properties?.createdDateTime}`;
    if (!states.has(key)) states.set(key, newWorkspaceState(resource, now()));
    const state = states.get(key);
    state.resource = resource;
    return state;
  }

  function nextId(state) {
    state.nextId += 1 + randomInt(7);
    return state.nextId;
  }

  function issueToken(state, owner, { comment, lifetimeSeconds } = {}) {
    const value = `dapi${randomBytes(16).toString('hex')}`;
    const created = now();
    const info = { token_id: createHash('sha256').update(`${value}:id`).digest('hex'), creation_time: created,
      expiry_time: lifetimeSeconds > 0 ? created + lifetimeSeconds * 1000 : -1, ...(comment ? { comment } : {}) };
    state.tokens.set(createHash('sha256').update(value).digest('hex'), { info, owner });
    return { token_value: value, token_info: clone(info) };
  }

  function ensureHome(state, userName) {
    const path = `/Users/${userName}`;
    if (!state.objects.has(path)) {
      const time = now();
      state.objects.set(path, { object_type: 'DIRECTORY', path, object_id: nextId(state), created_at: time, modified_at: time });
    }
  }

  function hasWorkspaceRole(resource, principal) {
    const target = lower(resource.id);
    const subscription = /^\/subscriptions\/([^/]+)\//i.exec(resource.id)?.[1];
    for (const assignment of store.resources.values()) {
      if (lower(assignment.type) !== 'microsoft.authorization/roleassignments') continue;
      const properties = assignment.properties ?? {}, scope = lower(properties.scope).replace(/\/$/, '');
      const role = /^\/subscriptions\/([^/]+)\/providers\/Microsoft\.Authorization\/roleDefinitions\/([^/]+)$/i.exec(properties.roleDefinitionId ?? '');
      if (!scope || !(target === scope || target.startsWith(`${scope}/`)) || lower(properties.principalId) !== principal
        || properties.condition || lower(role?.[1]) !== lower(subscription)) continue;
      if (workspaceAccessRoles.has(lower(role?.[2]))) return true;
    }
    return false;
  }

  async function authenticate(req, state) {
    const header = String(req.headers.authorization ?? '');
    const bearer = /^Bearer\s+(\S+)$/i.exec(header)?.[1];
    if (!bearer) throw new DatabricksApiError(401, '401', 'Credential was not sent or was of an unsupported type for this API.');
    if (bearer.startsWith('dapi')) {
      const entry = state.tokens.get(createHash('sha256').update(bearer).digest('hex'));
      if (!entry || entry.info.expiry_time !== -1 && entry.info.expiry_time <= now()) throw new DatabricksApiError(403, '403', 'Invalid access token.');
      return { userName: entry.owner, method: 'pat' };
    }
    const subscription = /^\/subscriptions\/([^/]+)\//i.exec(state.resource.id)?.[1];
    const claims = await verify({ authorization: `Bearer ${bearer}`, subscription });
    if (!claims) throw new DatabricksApiError(403, '403', 'Invalid access token.');
    if (!hasWorkspaceRole(state.resource, claims.principal)) {
      throw new DatabricksApiError(403, 'PERMISSION_DENIED', 'The Entra principal is not a user of this workspace. Grant it Owner or Contributor on the workspace resource.');
    }
    const userName = claims.applicationType === 'app' && claims.client ? lower(claims.client) : claims.principal;
    ensureHome(state, userName);
    return { userName, method: 'entra' };
  }

  // Clusters

  function refreshCluster(cluster) {
    const time = now();
    if (['PENDING', 'RESTARTING'].includes(cluster.state) && time >= cluster.transition_at) {
      Object.assign(cluster, { state: 'RUNNING', state_message: '', last_activity: cluster.transition_at, last_state_change_time: cluster.transition_at });
      if (cluster.start_time === undefined) cluster.start_time = cluster.transition_at;
    }
    const minutes = cluster.autotermination_minutes ?? 0;
    if (cluster.state === 'RUNNING' && minutes > 0 && !cluster.busy && time >= cluster.last_activity + minutes * 60000) {
      const at = cluster.last_activity + minutes * 60000;
      Object.assign(cluster, { state: 'TERMINATED', state_message: `Inactive cluster terminated (inactive for ${minutes} minutes).`,
        terminated_time: at, last_state_change_time: at,
        termination_reason: { code: 'INACTIVITY', type: 'SUCCESS', parameters: { inactivity_duration_min: String(minutes) } } });
    }
    return cluster;
  }

  function clusterView(cluster) {
    const { transition_at: _transition, last_activity: _activity, busy: _busy, ...view } = refreshCluster(cluster);
    return clone(view);
  }

  function getCluster(state, id) {
    const cluster = state.clusters.get(String(requiredString(id === undefined ? undefined : String(id), 'cluster_id')));
    if (!cluster) throw invalid(`Cluster ${id} does not exist`);
    return refreshCluster(cluster);
  }

  function beginStart(cluster, state, message) {
    const time = now();
    Object.assign(cluster, { state, state_message: message, transition_at: time + clusterStartupMs, last_state_change_time: time });
    delete cluster.terminated_time;
    delete cluster.termination_reason;
  }

  function createCluster(state, body, caller) {
    validateClusterSpec(body);
    const time = now();
    const id = clusterId(time);
    const cluster = {
      ...clone(body),
      cluster_id: id,
      cluster_name: body.cluster_name ?? '',
      driver_node_type_id: body.driver_node_type_id ?? body.node_type_id,
      ...(body.autoscale ? {} : { num_workers: body.num_workers ?? 0 }),
      autotermination_minutes: body.autotermination_minutes ?? 0,
      spark_conf: body.spark_conf ?? {},
      spark_env_vars: body.spark_env_vars ?? {},
      custom_tags: body.custom_tags ?? {},
      default_tags: { Vendor: 'Databricks', Creator: caller.userName, ClusterName: body.cluster_name ?? '', ClusterId: id },
      creator_user_name: caller.userName,
      cluster_source: body.cluster_source ?? 'API',
      enable_elastic_disk: body.enable_elastic_disk ?? true,
      disk_spec: body.disk_spec ?? {},
      init_scripts_safe_mode: false,
      state_message: '',
    };
    beginStart(cluster, 'PENDING', 'Finding instances for new nodes, acquiring more instances if necessary');
    state.clusters.set(id, cluster);
    return { cluster_id: id };
  }

  function terminateCluster(cluster, caller, code = 'USER_REQUEST') {
    if (cluster.state === 'TERMINATED') return;
    const time = now();
    Object.assign(cluster, { state: 'TERMINATED', state_message: 'Terminated by user', terminated_time: time, last_state_change_time: time,
      termination_reason: { code, type: 'SUCCESS', parameters: { username: caller.userName } } });
  }

  // DBFS

  function dbfsGet(state, path) {
    return state.dbfs.get(path) ?? null;
  }

  function dbfsEnsureParents(state, path) {
    const parts = splitPath(path);
    let current = '';
    for (const part of parts.slice(0, -1)) {
      current += `/${part}`;
      const entry = state.dbfs.get(current);
      if (entry && !entry.is_dir) throw duplicate(`A file or directory already exists at the input path ${current}.`);
      if (!entry) state.dbfs.set(current, { is_dir: true, modification_time: now() });
    }
  }

  function dbfsWrite(state, path, data, overwrite) {
    const existing = dbfsGet(state, path);
    if (existing && (existing.is_dir || !overwrite)) throw duplicate(`A file or directory already exists at the input path ${path}.`);
    const growth = data.length - (existing?.data?.length ?? 0);
    if (state.dbfsBytes + growth > maxDbfsBytes) throw new DatabricksApiError(400, 'QUOTA_EXCEEDED', `GlobalStack limits DBFS to ${maxDbfsBytes} bytes per workspace.`);
    dbfsEnsureParents(state, path);
    state.dbfs.set(path, { is_dir: false, data, modification_time: now() });
    state.dbfsBytes += growth;
  }

  function dbfsInfo(path, entry) {
    return { path, is_dir: entry.is_dir, file_size: entry.is_dir ? 0 : entry.data.length, modification_time: entry.modification_time };
  }

  function dbfsChildren(state, path) {
    const prefix = path === '/' ? '/' : `${path}/`;
    return [...state.dbfs.entries()].filter(([key]) => key !== path && key.startsWith(prefix) && !key.slice(prefix.length).includes('/'))
      .sort(([left], [right]) => left.localeCompare(right));
  }

  // Workspace objects

  function objectAt(state, path) {
    return state.objects.get(path) ?? null;
  }

  function objectInfo(entry) {
    const { content: _content, ...info } = entry;
    return { ...clone(info), resource_id: String(entry.object_id), ...(entry.content ? { size: entry.content.length } : {}) };
  }

  function objectChildren(state, path) {
    const prefix = path === '/' ? '/' : `${path}/`;
    return [...state.objects.entries()].filter(([key]) => key !== path && key.startsWith(prefix) && !key.slice(prefix.length).includes('/'))
      .sort(([left], [right]) => left.localeCompare(right));
  }

  function workspaceMkdirs(state, path) {
    let current = '';
    for (const part of splitPath(path)) {
      current += `/${part}`;
      const entry = state.objects.get(current);
      if (entry && entry.object_type !== 'DIRECTORY') throw duplicate(`Path (${current}) already exists.`);
      if (!entry) {
        const time = now();
        state.objects.set(current, { object_type: 'DIRECTORY', path: current, object_id: nextId(state), created_at: time, modified_at: time });
      }
    }
  }

  function workspaceImport(state, body) {
    let path = normalizeAbsolute(body.path, 'path', '/Workspace');
    if (path === '/') throw invalid('Cannot import to the root folder.');
    const format = String(body.format ?? 'SOURCE').toUpperCase();
    if (!['SOURCE', 'AUTO', 'RAW'].includes(format)) throw invalid(`GlobalStack supports SOURCE, AUTO and RAW imports; ${format} is not emulated.`);
    const content = body.content === undefined ? Buffer.alloc(0) : decodeBase64(body.content, 'content');
    if (content.length > 10 * megabyte) throw new DatabricksApiError(400, 'MAX_NOTEBOOK_SIZE_EXCEEDED', 'The imported content exceeds 10 MB.');
    let objectType = 'FILE', language = body.language === undefined ? undefined : String(body.language).toUpperCase();
    if (language !== undefined && !Object.hasOwn(languageExtensions, language)) throw invalid(`Invalid language: ${body.language}`);
    let stored = content;
    if (format === 'SOURCE') {
      if (!language) throw invalid('The language field is required when format is SOURCE.');
      objectType = 'NOTEBOOK';
    } else if (format === 'AUTO') {
      const extension = /\.([A-Za-z]+)$/.exec(path)?.[1]?.toLowerCase();
      const detected = extensionLanguages[extension];
      if (extension === 'ipynb') throw invalid('GlobalStack does not emulate Jupyter notebook imports.');
      if (detected && content.toString('utf8').startsWith(notebookHeaders[detected])) {
        objectType = 'NOTEBOOK';
        language = detected;
        path = path.slice(0, -(extension.length + 1));
      }
    }
    if (objectType === 'NOTEBOOK') {
      const text = content.toString('utf8');
      stored = Buffer.from(text.startsWith(notebookHeaders[language]) ? text : `${notebookHeaders[language]}\n${text}`);
    } else {
      language = undefined;
    }
    const parent = objectAt(state, parentOf(path));
    if (!parent || parent.object_type !== 'DIRECTORY') throw missing(`The parent folder (${parentOf(path)}) does not exist.`);
    const existing = objectAt(state, path);
    if (existing && (existing.object_type === 'DIRECTORY' || !bool(body.overwrite))) throw duplicate(`Path (${path}) already exists.`);
    const growth = stored.length - (existing?.content?.length ?? 0);
    if (state.objectBytes + growth > maxWorkspaceBytes) throw new DatabricksApiError(400, 'QUOTA_EXCEEDED', `GlobalStack limits workspace objects to ${maxWorkspaceBytes} bytes per workspace.`);
    const time = now();
    state.objects.set(path, { object_type: objectType, path, ...(language ? { language } : {}), object_id: existing?.object_id ?? nextId(state),
      created_at: existing?.created_at ?? time, modified_at: time, content: stored });
    state.objectBytes += growth;
  }

  // Secrets

  function getScope(state, name) {
    const scope = state.scopes.get(requiredString(name, 'scope'));
    if (!scope) throw missing(`Scope ${name} does not exist!`);
    return scope;
  }

  function runSecrets(state) {
    return Object.fromEntries([...state.scopes.entries()].map(([name, scope]) => [name, {
      backend: scope.backend_type,
      secrets: Object.fromEntries([...scope.secrets.entries()].map(([key, secret]) => [key, secret.value.toString('base64')])),
    }]));
  }

  function redact(text, state) {
    let output = String(text ?? '');
    const values = [...state.scopes.values()].flatMap(scope => [...scope.secrets.values()].map(secret => secret.value.toString('utf8')))
      .filter(value => value.length > 0).sort((left, right) => right.length - left.length);
    for (const value of values) output = output.split(value).join('[REDACTED]');
    return output;
  }

  // Jobs

  function validateTasks(tasks, { jobClusters = [], allowJobClusters = true, state }) {
    if (tasks === undefined) return [];
    if (!Array.isArray(tasks)) throw invalid('tasks must be an array.');
    if (tasks.length > 1000) throw invalid('A job can have at most 1000 tasks.');
    const keys = new Set();
    const clusterKeys = new Set(jobClusters.map(item => item?.job_cluster_key));
    for (const task of tasks) {
      if (!task || typeof task !== 'object') throw invalid('Each task must be an object.');
      const key = requiredString(task.task_key, 'task_key');
      if (!/^[\w-]{1,100}$/.test(key)) throw invalid(`Invalid task_key: ${key}`);
      if (keys.has(key)) throw invalid(`Task key ${key} is used more than once.`);
      keys.add(key);
      const unsupported = unsupportedTaskTypes.find(type => task[type] !== undefined);
      if (unsupported) throw invalid(`GlobalStack does not emulate ${unsupported} tasks. Supported task types are ${supportedTaskTypes.join(', ')}.`);
      const types = supportedTaskTypes.filter(type => task[type] !== undefined);
      if (types.length !== 1) throw invalid(`Task ${key} must define exactly one of ${supportedTaskTypes.join(', ')}.`);
      if (task.notebook_task) {
        requiredString(task.notebook_task.notebook_path, 'notebook_task.notebook_path');
        stringMap(task.notebook_task.base_parameters, 'notebook_task.base_parameters');
      }
      if (task.spark_python_task) {
        requiredString(task.spark_python_task.python_file, 'spark_python_task.python_file');
        if (task.spark_python_task.parameters !== undefined && !Array.isArray(task.spark_python_task.parameters)) throw invalid('spark_python_task.parameters must be an array.');
      }
      if (task.python_wheel_task) {
        requiredString(task.python_wheel_task.package_name, 'python_wheel_task.package_name');
        requiredString(task.python_wheel_task.entry_point, 'python_wheel_task.entry_point');
      }
      const compute = ['existing_cluster_id', 'new_cluster', 'job_cluster_key'].filter(field => task[field] !== undefined);
      if (compute.length !== 1) throw invalid('One of job_cluster_key, new_cluster, or existing_cluster_id must be specified.');
      if (task.existing_cluster_id !== undefined && !state.clusters.has(String(task.existing_cluster_id))) throw invalid(`Cluster ${task.existing_cluster_id} does not exist`);
      if (task.new_cluster !== undefined) validateClusterSpec(task.new_cluster, 'new_cluster.');
      if (task.job_cluster_key !== undefined && (!allowJobClusters || !clusterKeys.has(task.job_cluster_key))) {
        throw invalid(`The job cluster ${task.job_cluster_key} referenced by task ${key} is not defined.`);
      }
      const timeout = integer(task.timeout_seconds, 'timeout_seconds', { required: false });
      if (timeout !== undefined && timeout > 172800) throw invalid('timeout_seconds must not exceed 172800.');
    }
    for (const task of tasks) {
      for (const dependency of task.depends_on ?? []) {
        if (!keys.has(dependency?.task_key)) throw invalid(`Task ${task.task_key} depends on ${dependency?.task_key}, which is not defined.`);
      }
    }
    orderTasks(tasks);
    return tasks;
  }

  function orderTasks(tasks) {
    const byKey = new Map(tasks.map(task => [task.task_key, task]));
    const ordered = [], visiting = new Set(), done = new Set();
    const visit = task => {
      if (done.has(task.task_key)) return;
      if (visiting.has(task.task_key)) throw invalid(`The task dependency graph contains a cycle at ${task.task_key}.`);
      visiting.add(task.task_key);
      for (const dependency of task.depends_on ?? []) visit(byKey.get(dependency.task_key));
      visiting.delete(task.task_key);
      done.add(task.task_key);
      ordered.push(task);
    };
    tasks.forEach(visit);
    return ordered;
  }

  function normalizeJobSettings(settings, state) {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw invalid('Job settings must be an object.');
    const jobClusters = settings.job_clusters ?? [];
    if (!Array.isArray(jobClusters)) throw invalid('job_clusters must be an array.');
    for (const item of jobClusters) {
      requiredString(item?.job_cluster_key, 'job_clusters.job_cluster_key');
      validateClusterSpec(item.new_cluster, 'job_clusters.new_cluster.');
    }
    if (new Set(jobClusters.map(item => item.job_cluster_key)).size !== jobClusters.length) throw invalid('job_cluster_key values must be unique.');
    const tasks = validateTasks(settings.tasks, { jobClusters, state });
    const maxConcurrent = integer(settings.max_concurrent_runs, 'max_concurrent_runs', { required: false });
    if (maxConcurrent !== undefined && maxConcurrent > 1000) throw invalid('max_concurrent_runs must be between 0 and 1000.');
    const parameters = settings.parameters ?? [];
    if (!Array.isArray(parameters) || parameters.some(item => typeof item?.name !== 'string' || item.default === undefined)) {
      throw invalid('Job parameters require a name and a default value.');
    }
    if (new Set(parameters.map(item => item.name)).size !== parameters.length) throw invalid('Job parameter names must be unique.');
    return {
      ...clone(settings),
      name: settings.name ?? 'Untitled',
      email_notifications: settings.email_notifications ?? {},
      webhook_notifications: settings.webhook_notifications ?? {},
      timeout_seconds: settings.timeout_seconds ?? 0,
      max_concurrent_runs: maxConcurrent ?? 1,
      format: 'MULTI_TASK',
      ...(tasks.length ? { tasks: tasks.map(task => ({
        ...clone(task),
        run_if: task.run_if ?? 'ALL_SUCCESS',
        timeout_seconds: task.timeout_seconds ?? 0,
        email_notifications: task.email_notifications ?? {},
        ...(task.notebook_task ? { notebook_task: { ...clone(task.notebook_task), source: task.notebook_task.source ?? 'WORKSPACE' } } : {}),
      })) } : {}),
    };
  }

  function getJob(state, id) {
    const jobId = integer(id, 'job_id');
    const job = state.jobs.get(jobId);
    if (!job) throw invalid(`Job ${jobId} does not exist.`);
    return job;
  }

  function lifecycle(result) {
    const map = {
      SUCCESS: ['TERMINATED', 'SUCCESS', '', { code: 'SUCCESS', type: 'SUCCESS', message: '' }],
      FAILED: ['TERMINATED', 'FAILED', 'Workload failed, see run output for details', { code: 'RUN_EXECUTION_ERROR', type: 'CLIENT_ERROR' }],
      TIMEDOUT: ['TERMINATED', 'TIMEDOUT', 'Run timed out', { code: 'RUN_EXECUTION_ERROR', type: 'CLIENT_ERROR' }],
      CANCELED: ['TERMINATED', 'CANCELED', 'Run cancelled.', { code: 'CANCELED', type: 'SUCCESS' }],
      INTERNAL_ERROR: ['INTERNAL_ERROR', 'FAILED', '', { code: 'INTERNAL_ERROR', type: 'INTERNAL_ERROR' }],
      UPSTREAM_FAILED: ['SKIPPED', 'UPSTREAM_FAILED', 'Upstream task failed.', { code: 'SKIPPED', type: 'CLIENT_ERROR' }],
      UPSTREAM_CANCELED: ['SKIPPED', 'UPSTREAM_CANCELED', 'Upstream task was cancelled.', { code: 'SKIPPED', type: 'SUCCESS' }],
      SKIPPED: ['SKIPPED', undefined, '', { code: 'MAX_CONCURRENT_RUNS_EXCEEDED', type: 'CLIENT_ERROR' }],
    };
    return map[result];
  }

  function finish(run, result, message) {
    const [lifeCycle, resultState, defaultMessage, termination] = lifecycle(result);
    const time = now();
    const text = message ?? defaultMessage;
    run.state = { life_cycle_state: lifeCycle, ...(resultState ? { result_state: resultState } : {}), state_message: text,
      user_cancelled_or_timedout: ['CANCELED', 'TIMEDOUT'].includes(result) };
    run.status = { state: lifeCycle === 'SKIPPED' ? 'TERMINATED' : lifeCycle === 'INTERNAL_ERROR' ? 'TERMINATED' : lifeCycle,
      termination_details: { ...termination, message: text } };
    run.end_time = time;
    const started = run.start_time ?? time;
    run.execution_duration = run.execution_started ? time - run.execution_started : 0;
    run.setup_duration = run.execution_started ? run.execution_started - started : 0;
    run.cleanup_duration = 0;
    run.run_duration = time - started;
  }

  function markRunning(run) {
    run.state = { life_cycle_state: 'RUNNING', state_message: 'In run', user_cancelled_or_timedout: false };
    run.status = { state: 'RUNNING' };
    run.execution_started = now();
  }

  function runView(state, run) {
    const { execution_started: _started, parent_run_id: _parent, task_run_ids: taskRunIds, ...view } = run;
    return clone({ ...view, ...(taskRunIds ? { tasks: taskRunIds.map(id => runView(state, state.runs.get(id))) } : {}) });
  }

  function newRun(state, { job, tasks, caller, runName, runType, overriding, jobParameters }) {
    const runId = nextId(state);
    const time = now();
    const host = state.resource.properties.workspaceUrl;
    const run = {
      ...(job ? { job_id: job.job_id } : {}),
      run_id: runId,
      number_in_job: runId,
      original_attempt_run_id: runId,
      run_name: runName,
      creator_user_name: caller.userName,
      state: { life_cycle_state: 'PENDING', state_message: 'Waiting for cluster', user_cancelled_or_timedout: false },
      status: { state: 'PENDING' },
      start_time: time,
      setup_duration: 0,
      execution_duration: 0,
      cleanup_duration: 0,
      end_time: 0,
      run_duration: 0,
      trigger: 'ONE_TIME',
      run_type: runType,
      format: 'MULTI_TASK',
      run_page_url: `https://${host}/?o=${state.resource.properties.workspaceId}#job/${job?.job_id ?? runId}/run/${runId}`,
      ...(overriding && Object.keys(overriding).length ? { overriding_parameters: clone(overriding) } : {}),
      ...(jobParameters.length ? { job_parameters: jobParameters } : {}),
      task_run_ids: [],
    };
    state.runs.set(runId, run);
    for (const task of tasks) {
      const taskRunId = nextId(state);
      const { email_notifications: _email, ...definition } = clone(task);
      state.runs.set(taskRunId, {
        ...definition,
        ...(job ? { job_id: job.job_id } : {}),
        run_id: taskRunId,
        parent_run_id: runId,
        attempt_number: 0,
        state: { life_cycle_state: 'PENDING', state_message: '', user_cancelled_or_timedout: false },
        status: { state: 'PENDING' },
        start_time: 0,
        setup_duration: 0,
        execution_duration: 0,
        cleanup_duration: 0,
        end_time: 0,
        run_page_url: `https://${host}/?o=${state.resource.properties.workspaceId}#job/${job?.job_id ?? runId}/run/${taskRunId}`,
      });
      run.task_run_ids.push(taskRunId);
    }
    return run;
  }

  function resolveTaskSource(state, task) {
    if (task.notebook_task) {
      if (lower(task.notebook_task.source) === 'git') throw new Error('Git notebook sources are not emulated by GlobalStack.');
      const path = normalizeAbsolute(task.notebook_task.notebook_path, 'notebook_path', '/Workspace');
      const entry = objectAt(state, path);
      if (!entry || entry.object_type !== 'NOTEBOOK') throw new Error(`Unable to access the notebook "${path}". Either it does not exist, or the identity used to run this job lacks the required permissions.`);
      if (entry.language !== 'PYTHON') throw new Error(`Notebook ${path} is a ${entry.language} notebook. GlobalStack executes Python notebooks only.`);
      return { kind: 'notebook', source: parseNotebookCells(entry.content.toString('utf8'), path), sourceName: 'notebook.py' };
    }
    const file = String(task.spark_python_task.python_file);
    if (lower(task.spark_python_task.source) === 'git') throw new Error('Git Python file sources are not emulated by GlobalStack.');
    if (file.startsWith('dbfs:/')) {
      const path = normalizeAbsolute(file, 'python_file', 'dbfs:');
      const entry = dbfsGet(state, path);
      if (!entry || entry.is_dir) throw new Error(`File ${file} does not exist.`);
      return { kind: 'python', source: entry.data.toString('utf8'), sourceName: path.split('/').at(-1) };
    }
    if (file.startsWith('/Workspace/')) {
      const path = normalizeAbsolute(file, 'python_file', '/Workspace');
      const entry = objectAt(state, path);
      if (!entry || entry.object_type !== 'FILE') throw new Error(`File ${file} does not exist.`);
      return { kind: 'python', source: entry.content.toString('utf8'), sourceName: path.split('/').at(-1) };
    }
    throw new Error(`GlobalStack runs Python files from dbfs:/ or /Workspace/ paths only; ${file} is not supported.`);
  }

  async function executeTask(state, run, taskRun, context, signal) {
    const definition = taskRun;
    if (definition.python_wheel_task) {
      return { status: 'INTERNAL_ERROR', error: 'GlobalStack stores python_wheel_task definitions but does not run them.' };
    }
    let resolved;
    try { resolved = resolveTaskSource(state, definition); }
    catch (error) { return { status: 'INTERNAL_ERROR', error: error.message }; }
    if (definition.existing_cluster_id !== undefined) {
      const cluster = state.clusters.get(String(definition.existing_cluster_id));
      if (!cluster) return { status: 'INTERNAL_ERROR', error: `Cluster ${definition.existing_cluster_id} does not exist` };
      refreshCluster(cluster);
      if (cluster.state === 'TERMINATED') beginStart(cluster, 'PENDING', 'Starting cluster for job run');
      cluster.busy = (cluster.busy ?? 0) + 1;
      taskRun.cluster_instance = { cluster_id: cluster.cluster_id };
    } else {
      taskRun.cluster_instance = { cluster_id: clusterId(now()) };
    }
    const substitution = { ...context, taskKey: definition.task_key, taskRunId: taskRun.run_id };
    const widgets = resolved.kind === 'notebook' ? Object.fromEntries(Object.entries({
      ...context.jobParameters,
      ...stringMap(definition.notebook_task.base_parameters, 'base_parameters'),
      ...context.notebookParams,
    }).map(([key, value]) => [key, substitute(value, substitution)])) : {};
    const params = resolved.kind === 'python'
      ? (context.pythonParams ?? definition.spark_python_task.parameters ?? []).map(value => substitute(value, substitution)) : [];
    const timeoutSeconds = definition.timeout_seconds || context.jobTimeout || defaultTimeoutSeconds;
    try {
      return await runTask({ workspaceResourceId: state.resource.id, kind: resolved.kind, source: resolved.source, sourceName: resolved.sourceName,
        params, widgets, secrets: runSecrets(state), signal, timeoutSeconds });
    } catch (error) {
      return { status: 'INTERNAL_ERROR', error: error.message };
    } finally {
      if (definition.existing_cluster_id !== undefined) {
        const cluster = state.clusters.get(String(definition.existing_cluster_id));
        if (cluster) { refreshCluster(cluster); cluster.busy -= 1; cluster.last_activity = Math.max(cluster.last_activity ?? 0, now()); }
      }
    }
  }

  async function executeRun(state, run, context) {
    const controller = new AbortController();
    state.controllers.set(run.run_id, controller);
    try {
      markRunning(run);
      const tasks = orderTasks(run.task_run_ids.map(id => state.runs.get(id)));
      const results = new Map();
      for (const taskRun of tasks) {
        const upstream = (taskRun.depends_on ?? []).map(dependency => results.get(dependency.task_key));
        if (controller.signal.aborted) { finish(taskRun, 'CANCELED'); results.set(taskRun.task_key, 'CANCELED'); continue; }
        if (upstream.some(result => result === 'CANCELED' || result === 'UPSTREAM_CANCELED')) {
          finish(taskRun, 'UPSTREAM_CANCELED'); results.set(taskRun.task_key, 'UPSTREAM_CANCELED'); continue;
        }
        if (upstream.some(result => result !== 'SUCCESS')) { finish(taskRun, 'UPSTREAM_FAILED'); results.set(taskRun.task_key, 'UPSTREAM_FAILED'); continue; }
        taskRun.start_time = now();
        markRunning(taskRun);
        const outcome = await executeTask(state, run, taskRun, context, controller.signal);
        const status = controller.signal.aborted ? 'CANCELED' : outcome.status;
        state.outputs.set(taskRun.run_id, {
          ...(taskRun.notebook_task ? { notebook_output: outcome.notebookResult === null || outcome.notebookResult === undefined ? {} : { result: redact(outcome.notebookResult, state), truncated: false } } : {}),
          ...(taskRun.notebook_task ? {} : { logs: redact(outcome.logs ?? '', state), logs_truncated: false }),
          ...(outcome.error ? { error: redact(outcome.error, state) } : {}),
          ...(outcome.errorTrace ? { error_trace: redact(outcome.errorTrace, state) } : {}),
        });
        finish(taskRun, status, status === 'INTERNAL_ERROR' ? outcome.error : undefined);
        results.set(taskRun.task_key, status);
      }
      const values = [...results.values()];
      if (controller.signal.aborted) finish(run, 'CANCELED');
      else if (values.some(value => value === 'INTERNAL_ERROR')) {
        const failed = tasks.find(task => results.get(task.task_key) === 'INTERNAL_ERROR');
        finish(run, 'INTERNAL_ERROR', `Task ${failed.task_key} failed with message: ${failed.state.state_message}`);
      } else if (values.some(value => value === 'TIMEDOUT')) finish(run, 'TIMEDOUT');
      else if (values.every(value => value === 'SUCCESS')) finish(run, 'SUCCESS');
      else {
        const failed = tasks.find(task => results.get(task.task_key) === 'FAILED');
        finish(run, 'FAILED', failed ? `Task ${failed.task_key} failed with message: Workload failed, see run output for details. This caused all downstream tasks to get skipped.` : undefined);
      }
    } finally {
      state.controllers.delete(run.run_id);
    }
  }

  function startRun(state, { job, tasks, caller, runName, runType, overriding = {}, context, idempotencyToken }) {
    if (idempotencyToken !== undefined) {
      if (typeof idempotencyToken !== 'string' || idempotencyToken.length > 64) throw invalid('idempotency_token must be a string of at most 64 characters.');
      const known = state.idempotency.get(idempotencyToken);
      if (known && state.runs.has(known)) return state.runs.get(known);
    }
    const definitions = job ? job.settings.parameters ?? [] : [];
    const supplied = stringMap(overriding.job_parameters, 'job_parameters');
    for (const name of Object.keys(supplied)) {
      if (job && !definitions.some(item => item.name === name)) throw invalid(`Job parameter ${name} is not defined for job ${job.job_id}.`);
    }
    const jobParameters = Object.fromEntries(definitions.map(item => [item.name, String(supplied[item.name] ?? item.default)]));
    const run = newRun(state, { job, tasks, caller, runName, runType, overriding,
      jobParameters: definitions.map(item => ({ name: item.name, default: String(item.default), ...(Object.hasOwn(supplied, item.name) ? { value: supplied[item.name] } : {}) })) });
    if (idempotencyToken !== undefined) state.idempotency.set(idempotencyToken, run.run_id);
    const limit = job?.settings.max_concurrent_runs ?? Infinity;
    const active = [...state.runs.values()].filter(item => item.parent_run_id === undefined && item.run_id !== run.run_id
      && job && item.job_id === job.job_id && activeStates.has(item.state.life_cycle_state)).length;
    if (job && active >= limit) {
      finish(run, 'SKIPPED', `Skipping this run because the limit of ${limit} maximum concurrent runs has been reached.`);
      for (const id of run.task_run_ids) finish(state.runs.get(id), 'SKIPPED', 'Run skipped.');
      return run;
    }
    const promise = executeRun(state, run, { ...context, jobId: job?.job_id ?? null, runId: run.run_id, jobParameters })
      .catch(error => { finish(run, 'INTERNAL_ERROR', error.message); });
    pending.add(promise);
    promise.finally(() => pending.delete(promise));
    return run;
  }

  // Routes

  const routes = new Map();
  const route = (method, paths, handler) => { for (const path of [paths].flat()) routes.set(`${method} ${path}`, handler); };
  const both = path => [`/api/2.0/${path}`, `/api/2.1/${path}`];

  route('POST', '/api/2.0/token/create', ({ state, body, caller }) => {
    const lifetime = integer(body.lifetime_seconds, 'lifetime_seconds', { required: false, min: -1 });
    if (body.comment !== undefined && typeof body.comment !== 'string') throw invalid('comment must be a string.');
    return issueToken(state, caller.userName, { comment: body.comment, lifetimeSeconds: lifetime });
  });
  route('GET', '/api/2.0/token/list', ({ state, caller }) => ({
    token_infos: [...state.tokens.values()].filter(entry => entry.owner === caller.userName).map(entry => clone(entry.info)),
  }));
  route('POST', '/api/2.0/token/delete', ({ state, body, caller }) => {
    const id = requiredString(body.token_id, 'token_id');
    const match = [...state.tokens.entries()].find(([, entry]) => entry.info.token_id === id && entry.owner === caller.userName);
    if (!match) throw missing(`Token with ID ${id} does not exist.`);
    state.tokens.delete(match[0]);
    return {};
  });
  route('GET', '/api/2.0/preview/scim/v2/Me', ({ caller }) => ({
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], id: createHash('sha256').update(caller.userName).digest('hex').slice(0, 16),
    userName: caller.userName, displayName: caller.userName, active: true,
  }));

  route('POST', both('clusters/create'), ({ state, body, caller }) => createCluster(state, body, caller));
  route('GET', both('clusters/get'), ({ state, query }) => clusterView(getCluster(state, query.cluster_id)));
  route('GET', both('clusters/list'), ({ state }) => {
    const clusters = [...state.clusters.values()].map(clusterView);
    return clusters.length ? { clusters } : {};
  });
  route('GET', both('clusters/spark-versions'), () => ({ versions: [
    { key: '15.4.x-scala2.12', name: '15.4 LTS (includes Apache Spark 3.5.0, Scala 2.12)' },
    { key: '14.3.x-scala2.12', name: '14.3 LTS (includes Apache Spark 3.5.0, Scala 2.12)' },
  ] }));
  route('POST', both('clusters/start'), ({ state, body }) => {
    const cluster = getCluster(state, body.cluster_id);
    if (cluster.state !== 'TERMINATED') throw invalidState(`Cluster ${cluster.cluster_id} is in unexpected state ${titleCase(cluster.state)}.`);
    beginStart(cluster, 'PENDING', 'Starting Spark');
    return {};
  });
  route('POST', both('clusters/restart'), ({ state, body }) => {
    const cluster = getCluster(state, body.cluster_id);
    if (cluster.state !== 'RUNNING') throw invalidState(`Cluster ${cluster.cluster_id} is in unexpected state ${titleCase(cluster.state)}.`);
    beginStart(cluster, 'RESTARTING', 'Restarting Spark');
    return {};
  });
  route('POST', both('clusters/delete'), ({ state, body, caller }) => { terminateCluster(getCluster(state, body.cluster_id), caller); return {}; });
  route('POST', both('clusters/permanent-delete'), ({ state, body }) => {
    const cluster = getCluster(state, body.cluster_id);
    state.clusters.delete(cluster.cluster_id);
    return {};
  });

  route('POST', '/api/2.1/jobs/create', ({ state, body, caller }) => {
    const settings = normalizeJobSettings(body, state);
    const jobId = nextId(state);
    state.jobs.set(jobId, { job_id: jobId, creator_user_name: caller.userName, run_as_user_name: caller.userName, created_time: now(), settings });
    return { job_id: jobId };
  });
  route('GET', '/api/2.1/jobs/get', ({ state, query }) => clone(getJob(state, query.job_id)));
  route('GET', '/api/2.1/jobs/list', ({ state, query }) => {
    const limit = integer(query.limit ?? 20, 'limit', { min: 1 });
    if (limit > 100) throw invalid('limit must be between 1 and 100.');
    const offset = integer(query.offset ?? 0, 'offset');
    const jobs = [...state.jobs.values()].filter(job => query.name === undefined || job.settings.name === query.name).sort((a, b) => a.job_id - b.job_id);
    const page = jobs.slice(offset, offset + limit).map(job => {
      const view = clone(job);
      if (!bool(query.expand_tasks)) { delete view.settings.tasks; delete view.settings.job_clusters; }
      return view;
    });
    return { ...(page.length ? { jobs: page } : {}), has_more: offset + limit < jobs.length };
  });
  route('POST', '/api/2.1/jobs/update', ({ state, body }) => {
    const job = getJob(state, body.job_id);
    const merged = clone(job.settings);
    const updates = body.new_settings ?? {};
    for (const [field, value] of Object.entries(updates)) {
      if (['tasks', 'job_clusters'].includes(field) && Array.isArray(value)) {
        const key = field === 'tasks' ? 'task_key' : 'job_cluster_key';
        const items = [...(merged[field] ?? [])];
        for (const item of value) {
          const index = items.findIndex(existing => existing[key] === item?.[key]);
          if (index >= 0) items[index] = item; else items.push(item);
        }
        merged[field] = items;
      } else merged[field] = value;
    }
    for (const field of body.fields_to_remove ?? []) {
      const [collection, key] = String(field).split('/');
      if (key && ['tasks', 'job_clusters'].includes(collection)) {
        const name = collection === 'tasks' ? 'task_key' : 'job_cluster_key';
        merged[collection] = (merged[collection] ?? []).filter(item => item[name] !== key);
      } else delete merged[collection];
    }
    job.settings = normalizeJobSettings(merged, state);
    return {};
  });
  route('POST', '/api/2.1/jobs/reset', ({ state, body }) => {
    const job = getJob(state, body.job_id);
    job.settings = normalizeJobSettings(body.new_settings, state);
    return {};
  });
  route('POST', '/api/2.1/jobs/delete', ({ state, body }) => {
    const job = getJob(state, body.job_id);
    state.jobs.delete(job.job_id);
    return {};
  });
  route('POST', '/api/2.1/jobs/run-now', ({ state, body, caller }) => {
    const job = getJob(state, body.job_id);
    if (body.python_params !== undefined && (!Array.isArray(body.python_params) || body.python_params.some(value => typeof value !== 'string'))) {
      throw invalid('python_params must be an array of strings.');
    }
    const overriding = Object.fromEntries(['notebook_params', 'python_params', 'python_named_params', 'job_parameters']
      .filter(field => body[field] !== undefined).map(field => [field, body[field]]));
    const run = startRun(state, { job, tasks: job.settings.tasks ?? [], caller, runName: job.settings.name, runType: 'JOB_RUN', overriding,
      idempotencyToken: body.idempotency_token,
      context: { notebookParams: stringMap(body.notebook_params, 'notebook_params'), pythonParams: body.python_params, jobTimeout: job.settings.timeout_seconds } });
    return { run_id: run.run_id, number_in_job: run.number_in_job };
  });
  route('POST', '/api/2.1/jobs/runs/submit', ({ state, body, caller }) => {
    const tasks = validateTasks(body.tasks ?? [], { allowJobClusters: false, state });
    if (!tasks.length) throw invalid('runs/submit requires at least one task.');
    const run = startRun(state, { job: null, tasks: tasks.map(task => ({ run_if: 'ALL_SUCCESS', ...clone(task) })), caller,
      runName: body.run_name ?? 'Untitled', runType: 'SUBMIT_RUN', idempotencyToken: body.idempotency_token,
      context: { notebookParams: {}, pythonParams: undefined, jobTimeout: integer(body.timeout_seconds, 'timeout_seconds', { required: false }) } });
    return { run_id: run.run_id };
  });
  const getRun = (state, id) => {
    const runId = integer(id, 'run_id');
    const run = state.runs.get(runId);
    if (!run) throw invalid(`Run ${runId} does not exist.`);
    return run;
  };
  route('GET', '/api/2.1/jobs/runs/get', ({ state, query }) => runView(state, getRun(state, query.run_id)));
  route('GET', '/api/2.1/jobs/runs/list', ({ state, query }) => {
    if (bool(query.active_only) && bool(query.completed_only)) throw invalid('active_only and completed_only cannot both be true.');
    const limit = integer(query.limit ?? 20, 'limit', { min: 1 });
    if (limit > 25) throw invalid('limit must be between 1 and 25.');
    const offset = integer(query.offset ?? 0, 'offset');
    const jobId = integer(query.job_id, 'job_id', { required: false });
    const runs = [...state.runs.values()].filter(run => run.parent_run_id === undefined
      && (jobId === undefined || run.job_id === jobId)
      && (!bool(query.active_only) || activeStates.has(run.state.life_cycle_state))
      && (!bool(query.completed_only) || !activeStates.has(run.state.life_cycle_state))
      && (query.run_type === undefined || run.run_type === query.run_type))
      .sort((a, b) => b.start_time - a.start_time || b.run_id - a.run_id);
    const page = runs.slice(offset, offset + limit).map(run => {
      const view = runView(state, run);
      if (!bool(query.expand_tasks)) delete view.tasks;
      return view;
    });
    return { ...(page.length ? { runs: page } : {}), has_more: offset + limit < runs.length };
  });
  route('POST', '/api/2.1/jobs/runs/cancel', ({ state, body }) => {
    const run = getRun(state, body.run_id);
    state.controllers.get(run.parent_run_id ?? run.run_id)?.abort();
    return {};
  });
  route('POST', '/api/2.1/jobs/runs/delete', ({ state, body }) => {
    const run = getRun(state, body.run_id);
    if (run.parent_run_id !== undefined || activeStates.has(run.state.life_cycle_state)) throw invalid(`Run ${run.run_id} cannot be deleted while it is active or as a task run.`);
    for (const id of run.task_run_ids) { state.runs.delete(id); state.outputs.delete(id); }
    state.runs.delete(run.run_id);
    return {};
  });
  route('GET', '/api/2.1/jobs/runs/get-output', ({ state, query }) => {
    let run = getRun(state, query.run_id);
    if (run.task_run_ids) {
      if (run.task_run_ids.length !== 1) {
        throw invalid('Retrieving the output of runs with multiple tasks is not supported. Please retrieve the output of each individual task run instead.');
      }
      run = state.runs.get(run.task_run_ids[0]);
    }
    return { metadata: runView(state, run), ...clone(state.outputs.get(run.run_id) ?? {}) };
  });

  route('POST', '/api/2.0/dbfs/put', ({ state, body }) => {
    const path = normalizeAbsolute(body.path, 'path', 'dbfs:');
    const data = body.contents === undefined ? Buffer.alloc(0) : decodeBase64(body.contents, 'contents');
    if (data.length > megabyte) throw new DatabricksApiError(400, 'MAX_BLOCK_SIZE_EXCEEDED', 'The contents exceed the 1 MB limit for inline uploads.');
    dbfsWrite(state, path, data, bool(body.overwrite));
    return {};
  });
  route('POST', '/api/2.0/dbfs/create', ({ state, body }) => {
    const path = normalizeAbsolute(body.path, 'path', 'dbfs:');
    const existing = dbfsGet(state, path);
    if (existing && (existing.is_dir || !bool(body.overwrite))) throw duplicate(`A file or directory already exists at the input path ${path}.`);
    const handle = nextId(state);
    state.dbfsHandles.set(handle, { path, overwrite: bool(body.overwrite), chunks: [], size: 0 });
    return { handle };
  });
  route('POST', '/api/2.0/dbfs/add-block', ({ state, body }) => {
    const stream = state.dbfsHandles.get(integer(body.handle, 'handle'));
    if (!stream) throw missing(`The handle ${body.handle} does not exist.`);
    const data = decodeBase64(body.data, 'data');
    if (data.length > megabyte) throw new DatabricksApiError(400, 'MAX_BLOCK_SIZE_EXCEEDED', 'The block exceeds 1 MB.');
    if (stream.size + data.length > maxDbfsBytes) throw new DatabricksApiError(400, 'QUOTA_EXCEEDED', `GlobalStack limits DBFS to ${maxDbfsBytes} bytes per workspace.`);
    stream.chunks.push(data);
    stream.size += data.length;
    return {};
  });
  route('POST', '/api/2.0/dbfs/close', ({ state, body }) => {
    const handle = integer(body.handle, 'handle');
    const stream = state.dbfsHandles.get(handle);
    if (!stream) throw missing(`The handle ${body.handle} does not exist.`);
    state.dbfsHandles.delete(handle);
    dbfsWrite(state, stream.path, Buffer.concat(stream.chunks), stream.overwrite);
    return {};
  });
  route('GET', '/api/2.0/dbfs/read', ({ state, query }) => {
    const path = normalizeAbsolute(query.path, 'path', 'dbfs:');
    const offset = integer(query.offset ?? 0, 'offset');
    const length = integer(query.length ?? 524288, 'length');
    if (length > megabyte) throw new DatabricksApiError(400, 'MAX_READ_SIZE_EXCEEDED', 'The read length exceeds 1 MB.');
    const entry = dbfsGet(state, path);
    if (!entry) throw missing(`No file or directory exists on path ${path}.`);
    if (entry.is_dir) throw invalid(`The path ${path} is a directory.`);
    const data = entry.data.subarray(offset, offset + length);
    return { bytes_read: data.length, data: data.toString('base64') };
  });
  route('GET', '/api/2.0/dbfs/get-status', ({ state, query }) => {
    const path = normalizeAbsolute(query.path, 'path', 'dbfs:');
    const entry = dbfsGet(state, path);
    if (!entry) throw missing(`No file or directory exists on path ${path}.`);
    return dbfsInfo(path, entry);
  });
  route('GET', '/api/2.0/dbfs/list', ({ state, query }) => {
    const path = normalizeAbsolute(query.path, 'path', 'dbfs:');
    const entry = dbfsGet(state, path);
    if (!entry) throw missing(`No file or directory exists on path ${path}.`);
    const files = entry.is_dir ? dbfsChildren(state, path).map(([key, item]) => dbfsInfo(key, item)) : [dbfsInfo(path, entry)];
    return files.length ? { files } : {};
  });
  route('POST', '/api/2.0/dbfs/mkdirs', ({ state, body }) => {
    const path = normalizeAbsolute(body.path, 'path', 'dbfs:');
    const entry = dbfsGet(state, path);
    if (entry && !entry.is_dir) throw duplicate(`A file or directory already exists at the input path ${path}.`);
    dbfsEnsureParents(state, `${path}/x`);
    return {};
  });
  route('POST', '/api/2.0/dbfs/delete', ({ state, body }) => {
    const path = normalizeAbsolute(body.path, 'path', 'dbfs:');
    const entry = dbfsGet(state, path);
    if (!entry) return {};
    if (path === '/') throw invalid('Cannot delete the DBFS root.');
    const prefix = `${path}/`;
    const children = [...state.dbfs.keys()].filter(key => key.startsWith(prefix));
    if (entry.is_dir && children.length && !bool(body.recursive)) throw new DatabricksApiError(400, 'IO_ERROR', `Directory ${path} is not empty. Use recursive delete.`);
    for (const key of [path, ...children]) {
      state.dbfsBytes -= state.dbfs.get(key).data?.length ?? 0;
      state.dbfs.delete(key);
    }
    return {};
  });
  route('POST', '/api/2.0/dbfs/move', ({ state, body }) => {
    const source = normalizeAbsolute(body.source_path, 'source_path', 'dbfs:');
    const destination = normalizeAbsolute(body.destination_path, 'destination_path', 'dbfs:');
    if (source === '/') throw invalid('Cannot move the DBFS root.');
    const entry = dbfsGet(state, source);
    if (!entry) throw missing(`No file or directory exists on path ${source}.`);
    if (dbfsGet(state, destination)) throw duplicate(`A file or directory already exists at the input path ${destination}.`);
    if (destination.startsWith(`${source}/`)) throw invalid('Cannot move a directory into itself.');
    dbfsEnsureParents(state, destination);
    for (const key of [...state.dbfs.keys()].filter(key => key === source || key.startsWith(`${source}/`))) {
      state.dbfs.set(destination + key.slice(source.length), state.dbfs.get(key));
      state.dbfs.delete(key);
    }
    return {};
  });

  route('POST', '/api/2.0/workspace/import', ({ state, body }) => { workspaceImport(state, body); return {}; });
  route('GET', '/api/2.0/workspace/export', ({ state, query, res }) => {
    const path = normalizeAbsolute(query.path, 'path', '/Workspace');
    const entry = objectAt(state, path);
    if (!entry) throw missing(`Path (${path}) doesn't exist.`);
    const format = String(query.format ?? 'SOURCE').toUpperCase();
    if (entry.object_type === 'DIRECTORY') throw invalid('GlobalStack does not export directories.');
    if (!['SOURCE', 'AUTO', 'RAW'].includes(format)) throw invalid(`GlobalStack supports SOURCE, AUTO and RAW exports; ${format} is not emulated.`);
    if (bool(query.direct_download)) {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': entry.content.length });
      res.end(entry.content);
      return undefined;
    }
    return { content: entry.content.toString('base64'),
      ...(entry.object_type === 'NOTEBOOK' ? { file_type: languageExtensions[entry.language] } : {}) };
  });
  route('GET', '/api/2.0/workspace/get-status', ({ state, query }) => {
    const path = normalizeAbsolute(query.path, 'path', '/Workspace');
    const entry = objectAt(state, path);
    if (!entry) throw missing(`Path (${path}) doesn't exist.`);
    return objectInfo(entry);
  });
  route('GET', '/api/2.0/workspace/list', ({ state, query }) => {
    const path = normalizeAbsolute(query.path, 'path', '/Workspace');
    const entry = objectAt(state, path);
    if (!entry) throw missing(`Path (${path}) doesn't exist.`);
    const objects = entry.object_type === 'DIRECTORY' ? objectChildren(state, path).map(([, item]) => objectInfo(item)) : [objectInfo(entry)];
    return objects.length ? { objects } : {};
  });
  route('POST', '/api/2.0/workspace/mkdirs', ({ state, body }) => { workspaceMkdirs(state, normalizeAbsolute(body.path, 'path', '/Workspace')); return {}; });
  route('POST', '/api/2.0/workspace/delete', ({ state, body }) => {
    const path = normalizeAbsolute(body.path, 'path', '/Workspace');
    if (['/', '/Users', '/Shared'].includes(path)) throw invalid(`Cannot delete ${path}.`);
    const entry = objectAt(state, path);
    if (!entry) throw missing(`Path (${path}) doesn't exist.`);
    const children = [...state.objects.keys()].filter(key => key.startsWith(`${path}/`));
    if (children.length && !bool(body.recursive)) throw new DatabricksApiError(400, 'DIRECTORY_NOT_EMPTY', `Folder (${path}) is not empty.`);
    for (const key of [path, ...children]) {
      state.objectBytes -= state.objects.get(key).content?.length ?? 0;
      state.objects.delete(key);
    }
    return {};
  });

  route('POST', '/api/2.0/secrets/scopes/create', ({ state, body, caller }) => {
    const name = requiredString(body.scope, 'scope');
    if (!/^[\w\-.@]{1,128}$/.test(name)) throw invalid('Scope name can only contain alphanumeric characters, dashes, underscores, periods and at signs, and may not exceed 128 characters.');
    if (state.scopes.has(name)) throw duplicate(`Scope ${name} already exists!`);
    if (body.initial_manage_principal !== undefined && body.initial_manage_principal !== 'users' && lower(state.resource.sku?.name) === 'standard') {
      throw invalid('Premium Tier is disabled in this workspace. Secret scopes can only be created with initial_manage_principal "users".');
    }
    const backend = String(body.scope_backend_type ?? 'DATABRICKS').toUpperCase();
    if (!['DATABRICKS', 'AZURE_KEYVAULT'].includes(backend)) throw invalid(`Invalid scope_backend_type: ${body.scope_backend_type}`);
    let keyvault;
    if (backend === 'AZURE_KEYVAULT') {
      if (caller.method !== 'entra') throw invalid('Scope with Azure KeyVault must have userAADToken defined!');
      const metadata = body.backend_azure_keyvault ?? {};
      if (!/^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.KeyVault\/vaults\/[-\w]{3,24}$/i.test(metadata.resource_id ?? '')
        || !/^https:\/\/[-\w]{3,24}\.vault\.azure\.net\/?$/i.test(metadata.dns_name ?? '')) {
        throw invalid('backend_azure_keyvault requires the Key Vault resource_id and dns_name.');
      }
      keyvault = { resource_id: metadata.resource_id, dns_name: metadata.dns_name };
    }
    state.scopes.set(name, { backend_type: backend, ...(keyvault ? { keyvault_metadata: keyvault } : {}), secrets: new Map() });
    return {};
  });
  route('GET', '/api/2.0/secrets/scopes/list', ({ state }) => {
    const scopes = [...state.scopes.entries()].map(([name, scope]) => ({ name, backend_type: scope.backend_type, ...(scope.keyvault_metadata ? { keyvault_metadata: clone(scope.keyvault_metadata) } : {}) }));
    return scopes.length ? { scopes } : {};
  });
  route('POST', '/api/2.0/secrets/scopes/delete', ({ state, body }) => {
    getScope(state, body.scope);
    state.scopes.delete(body.scope);
    return {};
  });
  route('POST', '/api/2.0/secrets/put', ({ state, body }) => {
    const scope = getScope(state, body.scope);
    if (scope.backend_type !== 'DATABRICKS') throw invalid(`Scope ${body.scope} is backed by Azure Key Vault. Manage its secrets in the Key Vault.`);
    const key = requiredString(body.key, 'key');
    if (!/^[\w\-.]{1,128}$/.test(key)) throw invalid('Secret key can only contain alphanumeric characters, dashes, underscores and periods, and may not exceed 128 characters.');
    if ((body.string_value === undefined) === (body.bytes_value === undefined)) throw invalid('Exactly one of string_value or bytes_value must be specified.');
    const value = body.string_value !== undefined ? Buffer.from(String(body.string_value)) : decodeBase64(body.bytes_value, 'bytes_value');
    if (value.length > 128 * 1024) throw invalid('Secret value exceeds the maximum size of 128 KB.');
    scope.secrets.set(key, { value, last_updated_timestamp: now() });
    return {};
  });
  route('GET', '/api/2.0/secrets/list', ({ state, query }) => {
    const scope = getScope(state, query.scope);
    const secrets = [...scope.secrets.entries()].map(([key, secret]) => ({ key, last_updated_timestamp: secret.last_updated_timestamp }));
    return secrets.length ? { secrets } : {};
  });
  route('GET', '/api/2.0/secrets/get', ({ state, query }) => {
    const scope = getScope(state, query.scope);
    if (scope.backend_type !== 'DATABRICKS') throw invalid(`GlobalStack cannot read secrets from Azure Key Vault-backed scope ${query.scope}.`);
    const secret = scope.secrets.get(requiredString(query.key, 'key'));
    if (!secret) throw missing(`Failed to get secret ${query.key} for scope ${query.scope}.`);
    return { key: query.key, value: secret.value.toString('base64') };
  });
  route('POST', '/api/2.0/secrets/delete', ({ state, body }) => {
    const scope = getScope(state, body.scope);
    if (scope.backend_type !== 'DATABRICKS') throw invalid(`Scope ${body.scope} is backed by Azure Key Vault. Manage its secrets in the Key Vault.`);
    if (!scope.secrets.delete(requiredString(body.key, 'key'))) throw missing(`Secret ${body.key} does not exist in scope ${body.scope}.`);
    return {};
  });

  async function handle(req, res) {
    try {
      const url = new URL(req.url, 'http://localhost');
      const resource = workspaceForHost(forwardedHost(req.headers) ?? req.headers.host);
      if (!resource) throw new DatabricksApiError(404, 'RESOURCE_DOES_NOT_EXIST', 'No Azure Databricks workspace is deployed for this host. Call the workspaceUrl of a workspace created through ARM.');
      const state = stateFor(resource);
      const caller = await authenticate(req, state);
      const path = url.pathname.length > 1 ? url.pathname.replace(/\/$/, '') : url.pathname;
      if (/^\/api\/2\.\d\/sql\//.test(path)) {
        throw new DatabricksApiError(501, 'NOT_IMPLEMENTED', 'GlobalStack does not emulate SQL warehouses or SQL statement execution.');
      }
      const handler = routes.get(`${req.method} ${path}`);
      if (!handler) throw new DatabricksApiError(404, 'ENDPOINT_NOT_FOUND', `No API found for '${req.method} ${path}'`);
      const body = req.method === 'GET' ? {} : await readJson(req);
      const query = Object.fromEntries(url.searchParams.entries());
      const result = await handler({ state, body, query: { ...body, ...query }, caller, res });
      if (result !== undefined) sendJson(res, 200, result);
    } catch (error) {
      if (res.headersSent) return res.destroy();
      if (error instanceof DatabricksApiError) return sendJson(res, error.status, { error_code: error.code, message: error.message });
      sendJson(res, 500, { error_code: 'INTERNAL_ERROR', message: 'The local Databricks workspace API failed.' });
    }
  }

  return {
    handle,
    workspaceForHost,
    async settled() { while (pending.size) await Promise.allSettled([...pending]); },
    async dispose() {
      for (const state of states.values()) for (const controller of state.controllers.values()) controller.abort();
      while (pending.size) await Promise.allSettled([...pending]);
    },
    // Operator bootstrap: Azure issues the first token through an Entra-authenticated session.
    createPersonalAccessToken({ workspaceResourceId, userName, comment, lifetimeSeconds }) {
      const resource = store.resources.get(lower(workspaceResourceId));
      if (lower(resource?.type) !== 'microsoft.databricks/workspaces') throw new Error('The Databricks workspace is not deployed.');
      const state = stateFor(resource);
      ensureHome(state, userName);
      return issueToken(state, userName, { comment, lifetimeSeconds });
    },
  };
}

export function createDatabricksWorkspaceServer(service, options = {}) {
  return createServer(withHostAllowlist((req, res) => service.handle(req, res), options));
}
