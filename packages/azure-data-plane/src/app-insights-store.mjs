import { randomUUID } from 'node:crypto';
import { KqlError, runKql } from './kql.mjs';

const lower = value => String(value ?? '').toLowerCase();
const severities = { verbose: 0, information: 1, warning: 2, error: 3, critical: 4 };
const tableSchemas = {
  requests: ['timestamp', 'id', 'name', 'url', 'success', 'resultCode', 'duration', 'performanceBucket', 'itemType', 'customDimensions', 'customMeasurements', 'operation_Name', 'operation_Id', 'operation_ParentId', 'session_Id', 'user_Id', 'cloud_RoleName', 'cloud_RoleInstance', 'appId', 'appName', 'iKey', 'sdkVersion', 'itemId', 'itemCount'],
  dependencies: ['timestamp', 'id', 'target', 'type', 'name', 'data', 'success', 'resultCode', 'duration', 'performanceBucket', 'itemType', 'customDimensions', 'customMeasurements', 'operation_Name', 'operation_Id', 'operation_ParentId', 'session_Id', 'user_Id', 'cloud_RoleName', 'cloud_RoleInstance', 'appId', 'appName', 'iKey', 'sdkVersion', 'itemId', 'itemCount'],
  traces: ['timestamp', 'message', 'severityLevel', 'itemType', 'customDimensions', 'customMeasurements', 'operation_Name', 'operation_Id', 'operation_ParentId', 'session_Id', 'user_Id', 'cloud_RoleName', 'cloud_RoleInstance', 'appId', 'appName', 'iKey', 'sdkVersion', 'itemId', 'itemCount'],
  exceptions: ['timestamp', 'problemId', 'type', 'message', 'outerMessage', 'outerType', 'severityLevel', 'details', 'itemType', 'customDimensions', 'customMeasurements', 'operation_Name', 'operation_Id', 'operation_ParentId', 'cloud_RoleName', 'cloud_RoleInstance', 'appId', 'appName', 'iKey', 'sdkVersion', 'itemId', 'itemCount'],
  customEvents: ['timestamp', 'name', 'itemType', 'customDimensions', 'customMeasurements', 'operation_Name', 'operation_Id', 'operation_ParentId', 'cloud_RoleName', 'cloud_RoleInstance', 'appId', 'appName', 'iKey', 'sdkVersion', 'itemId', 'itemCount'],
  customMetrics: ['timestamp', 'name', 'value', 'valueCount', 'valueSum', 'valueMin', 'valueMax', 'valueStdDev', 'itemType', 'customDimensions', 'operation_Name', 'operation_Id', 'operation_ParentId', 'cloud_RoleName', 'cloud_RoleInstance', 'appId', 'appName', 'iKey', 'sdkVersion', 'itemId'],
};
// Workspace-based tables share the stored rows under their Log Analytics column names.
const workspaceTables = {
  AppRequests: ['requests', { Id: 'id', Name: 'name', Url: 'url', Success: 'success', ResultCode: 'resultCode', DurationMs: 'duration' }],
  AppDependencies: ['dependencies', { Id: 'id', Target: 'target', DependencyType: 'type', Name: 'name', Data: 'data', Success: 'success', ResultCode: 'resultCode', DurationMs: 'duration' }],
  AppTraces: ['traces', { Message: 'message', SeverityLevel: 'severityLevel' }],
  AppExceptions: ['exceptions', { ProblemId: 'problemId', ExceptionType: 'type', OuterMessage: 'outerMessage', SeverityLevel: 'severityLevel', Details: 'details' }],
  AppEvents: ['customEvents', { Name: 'name' }],
  AppMetrics: ['customMetrics', { Name: 'name', Sum: 'valueSum', Min: 'valueMin', Max: 'valueMax', ItemCount: 'valueCount' }],
};
const commonWorkspaceColumns = { TimeGenerated: 'timestamp', OperationName: 'operation_Name', OperationId: 'operation_Id', ParentId: 'operation_ParentId', Properties: 'customDimensions', Measurements: 'customMeasurements', AppRoleName: 'cloud_RoleName', AppRoleInstance: 'cloud_RoleInstance', SDKVersion: 'sdkVersion', IKey: 'iKey', Type: null, _ResourceId: null };
const llmLogColumns = ['TimeGenerated', 'CorrelationId', 'ApiId', 'OperationId', 'ProductId', 'SubscriptionId', 'DeploymentName', 'ModelName', 'PromptTokens', 'CompletionTokens', 'TotalTokens', 'IsStreamCompletion', 'RequestMessages', 'ResponseMessages', 'Region', '_ResourceId'];

/** Parses an Application Insights duration ("d.hh:mm:ss.fffffff" or "hh:mm:ss.fff") into milliseconds. */
export function parseDuration(value) {
  if (typeof value === 'number') return value;
  const match = /^(?:(\d+)\.)?(\d{1,2}):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(String(value ?? ''));
  if (!match) return null;
  return ((Number(match[1] ?? 0) * 24 + Number(match[2])) * 60 + Number(match[3])) * 60000 + Number(match[4]) * 1000;
}

const normalizeKey = value => lower(value).replace(/-/g, '');

/** In-memory Application Insights telemetry and Log Analytics side tables, keyed by component and workspace. */
export function createAppInsightsStore({ now = () => Date.now(), maxRowsPerTable = 50000 } = {}) {
  const components = new Map();
  const workspaces = new Map();
  const workspaceFor = key => {
    const id = lower(key);
    if (!workspaces.has(id)) workspaces.set(id, { tables: new Map(), resourceId: null });
    return workspaces.get(id);
  };
  const append = (rows, items) => { rows.push(...items); if (rows.length > maxRowsPerTable) rows.splice(0, rows.length - maxRowsPerTable); };
  const findComponent = predicate => [...components.values()].find(predicate);
  const resolveWorkspaceKeys = workspace => [workspace?.resourceId, workspace?.customerId, workspace?.name].filter(Boolean).map(lower);

  function toRow(component, envelope) {
    const data = envelope?.data ?? {};
    const base = data.baseData ?? {};
    const tags = envelope.tags ?? {};
    const common = {
      timestamp: new Date(Date.parse(envelope.time) || now()).toISOString(),
      customDimensions: base.properties ?? {}, customMeasurements: base.measurements ?? null,
      operation_Name: tags['ai.operation.name'] ?? null, operation_Id: tags['ai.operation.id'] ?? null,
      operation_ParentId: tags['ai.operation.parentId'] ?? null, session_Id: tags['ai.session.id'] ?? null,
      user_Id: tags['ai.user.id'] ?? null, cloud_RoleName: tags['ai.cloud.role'] ?? null,
      cloud_RoleInstance: tags['ai.cloud.roleInstance'] ?? null, appId: component.appId, appName: component.name,
      iKey: component.instrumentationKey, sdkVersion: tags['ai.internal.sdkVersion'] ?? null, itemId: randomUUID(),
      itemCount: Number(envelope.sampleRate) > 0 && Number(envelope.sampleRate) < 100 ? Math.round(100 / Number(envelope.sampleRate)) : 1,
    };
    const severity = value => typeof value === 'number' ? value : severities[lower(value)] ?? null;
    switch (data.baseType) {
      case 'RequestData': return ['requests', [{ ...common, itemType: 'request', id: base.id ?? null, name: base.name ?? null, url: base.url ?? null,
        success: base.success !== false && base.success !== 'false', resultCode: String(base.responseCode ?? base.resultCode ?? ''), duration: parseDuration(base.duration) }]];
      case 'RemoteDependencyData': return ['dependencies', [{ ...common, itemType: 'dependency', id: base.id ?? null, name: base.name ?? null,
        target: base.target ?? null, type: base.type ?? null, data: base.data ?? null, success: base.success !== false && base.success !== 'false',
        resultCode: String(base.resultCode ?? ''), duration: parseDuration(base.duration) }]];
      case 'MessageData': return ['traces', [{ ...common, itemType: 'trace', message: base.message ?? '', severityLevel: severity(base.severityLevel) }]];
      case 'ExceptionData': {
        const first = base.exceptions?.[0] ?? {};
        return ['exceptions', [{ ...common, itemType: 'exception', problemId: base.problemId ?? `${first.typeName ?? 'Exception'}`,
          type: first.typeName ?? null, message: first.message ?? null, outerMessage: first.message ?? null, outerType: first.typeName ?? null,
          severityLevel: severity(base.severityLevel), details: base.exceptions ?? [] }]];
      }
      case 'EventData': return ['customEvents', [{ ...common, itemType: 'customEvent', name: base.name ?? null }]];
      case 'MetricData': return ['customMetrics', (base.metrics ?? []).map(metric => ({ ...common, itemType: 'customMetric', name: metric.name ?? null,
        value: metric.value ?? null, valueCount: metric.count ?? 1, valueSum: metric.value ?? null, valueMin: metric.min ?? metric.value ?? null,
        valueMax: metric.max ?? metric.value ?? null, valueStdDev: metric.stdDev ?? 0, customMeasurements: undefined }))];
      default: return null;
    }
  }

  return {
    captureSnapshot() {
      const apps = new Map();
      const logs = new Map();
      for (const [id, app] of components) apps.set(id, { appId: app.appId, tables: app.tables });
      // Names, customer IDs and resource IDs can alias one set of tables.
      for (const workspace of new Set(workspaces.values())) {
        if (!workspace.tables.size) continue;
        if (!workspace.resourceId) throw new Error('Unregistered workspace logs');
        logs.set(lower(workspace.resourceId), workspace.tables);
      }
      return { apps, logs };
    },

    restoreSnapshot(saved) {
      const { apps, logs } = structuredClone(saved);
      const assignments = [];
      for (const [id, { appId, tables }] of apps) {
        const app = components.get(id);
        if (!app || app.appId !== appId || !Object.keys(tableSchemas).every(key => tables.has(key))) {
          throw new Error('Missing or changed component');
        }
        assignments.push([app, tables]);
      }
      for (const [id, tables] of logs) {
        const workspace = workspaces.get(id);
        if (!workspace || lower(workspace.resourceId) !== id) throw new Error('Missing workspace');
        assignments.push([workspace, tables]);
      }
      for (const [, tables] of assignments) {
        for (const rows of tables.values()) {
          if (!Array.isArray(rows) || rows.length > maxRowsPerTable) throw new Error('Invalid telemetry rows');
        }
      }
      for (const [target, tables] of assignments) target.tables = tables;
    },

    registerComponent({ resourceId, name, appId, instrumentationKey, workspace = null }) {
      components.set(lower(resourceId), { resourceId, name, appId: lower(appId), instrumentationKey: lower(instrumentationKey), workspace,
        tables: components.get(lower(resourceId))?.tables ?? new Map(Object.keys(tableSchemas).map(table => [table, []])) });
    },
    unregisterComponent({ resourceId }) { components.delete(lower(resourceId)); },
    registerWorkspace({ resourceId, customerId, name }) {
      const shared = workspaceFor(resourceId ?? customerId ?? name);
      if (resourceId) shared.resourceId = resourceId;
      for (const key of resolveWorkspaceKeys({ resourceId, customerId, name })) workspaces.set(key, shared);
    },
    unregisterWorkspace({ resourceId, customerId, name }) { for (const key of resolveWorkspaceKeys({ resourceId, customerId, name })) workspaces.delete(key); },

    /** Accepts Breeze envelopes and returns the track response body and status. */
    track(envelopes) {
      const errors = [];
      let accepted = 0;
      envelopes.forEach((envelope, index) => {
        const key = normalizeKey(envelope?.iKey ?? /^Microsoft\.ApplicationInsights\.([0-9a-f]{32})\./i.exec(envelope?.name ?? '')?.[1]);
        const component = key && findComponent(item => normalizeKey(item.instrumentationKey) === key);
        if (!component) { errors.push({ index, statusCode: 400, message: 'Invalid instrumentation key' }); return; }
        const converted = envelope && typeof envelope === 'object' ? toRow(component, envelope) : null;
        if (!converted) { errors.push({ index, statusCode: 400, message: `Unsupported or missing telemetry data type '${envelope?.data?.baseType}'` }); return; }
        append(component.tables.get(converted[0]), converted[1]);
        accepted += 1;
      });
      const status = !envelopes.length ? 400 : accepted === envelopes.length ? 200 : accepted ? 206 : 400;
      return { status, body: { itemsReceived: envelopes.length, itemsAccepted: accepted, appId: null, errors } };
    },

    /** Writes rows into a Log Analytics table such as ApiManagementGatewayLlmLog for a workspace (resource ID, customer ID or name). */
    writeLogs({ workspace, table, rows }) {
      if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(table ?? '')) throw new Error('Invalid Log Analytics table name');
      const target = workspaceFor(workspace);
      if (!target.tables.has(table)) target.tables.set(table, []);
      append(target.tables.get(table), rows.map(row => ({ TimeGenerated: new Date(now()).toISOString(), ...row })));
    },

    /** Returns the ARM resource ID behind an App Insights app ID, or null. */
    resolveAppResource(appId) {
      return findComponent(item => item.appId === lower(appId) || lower(item.resourceId) === lower(appId))?.resourceId ?? null;
    },
    /** Returns the ARM resource ID behind a workspace customer ID, name or resource ID, or null. */
    resolveWorkspaceResource(workspaceId) { return workspaces.get(lower(workspaceId))?.resourceId ?? null; },

    queryApp({ appId, query }) {
      const component = findComponent(item => item.appId === lower(appId) || lower(item.resourceId) === lower(appId));
      if (!component) return { status: 404, body: { error: { code: 'PathNotFoundError', message: `The requested path does not exist: application '${appId}'.` } } };
      return execute(query, component.tables, tableSchemas);
    },

    queryWorkspace({ workspaceId, query }) {
      const workspace = workspaces.get(lower(workspaceId));
      if (!workspace) return { status: 404, body: { error: { code: 'WorkspaceNotFoundError', message: `The workspace could not be found: '${workspaceId}'.` } } };
      const keys = new Set([...workspaces.entries()].filter(([, value]) => value === workspace).map(([key]) => key));
      const tables = new Map(workspace.tables);
      const schemas = { ApiManagementGatewayLlmLog: llmLogColumns };
      if (!tables.has('ApiManagementGatewayLlmLog')) tables.set('ApiManagementGatewayLlmLog', []);
      const linked = [...components.values()].filter(component => resolveWorkspaceKeys(component.workspace).some(key => keys.has(key)));
      for (const [name, [source, specific]] of Object.entries(workspaceTables)) {
        const mapping = { ...commonWorkspaceColumns, ...specific };
        schemas[name] = Object.keys(mapping);
        tables.set(name, linked.flatMap(component => component.tables.get(source).map(row => Object.fromEntries(Object.entries(mapping).map(([column, from]) =>
          [column, column === 'Type' ? name : column === '_ResourceId' ? lower(component.resourceId) : row[from] ?? null])))));
      }
      return execute(query, tables, schemas);
    },
  };

  function execute(query, tables, schemas) {
    try { return { status: 200, body: runKql(query, tables, { now: now(), schemas }) }; }
    catch (error) {
      if (!(error instanceof KqlError)) throw error;
      return { status: 400, body: { error: { code: 'BadArgumentError', message: 'The request had some invalid properties',
        innererror: { code: error.code, message: error.message } } } };
    }
  }
}
