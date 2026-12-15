import assert from 'node:assert/strict';

const subscriptionOf = id => /^\/subscriptions\/([^/]+)\//i.exec(id ?? '')?.[1]?.toLowerCase();
const serviceUri = surface => new RegExp(`^https://([a-z0-9]{3,24})\\.${surface}\\.core\\.windows\\.net/?$`);

/**
 * Identity-based storage connections other than host storage, as the Functions storage extensions read them:
 * <prefix>__blobServiceUri, <prefix>__serviceUri (blob), <prefix>__queueServiceUri and <prefix>__accountName.
 * Only accounts deployed in the workload subscription are served; other values stay as they are and are not reachable.
 */
export function resolveNativeStorageConnections({ settings, router, subscriptionId }) {
  assert.ok(subscriptionId);
  const prefixes = new Map();
  for (const [name, value] of Object.entries(settings)) {
    const match = /^([A-Za-z][A-Za-z0-9_]{0,79}?)__(accountName|blobServiceUri|serviceUri|queueServiceUri)$/.exec(name);
    if (!match || match[1].toLowerCase() === 'azurewebjobsstorage' || typeof value !== 'string') continue;
    if (!prefixes.has(match[1])) prefixes.set(match[1], {});
    prefixes.get(match[1])[match[2]] = value;
  }
  const deployed = account => Boolean(account) && subscriptionOf(router.account(account)?.resourceId) === subscriptionId;
  const connections = [];
  for (const [prefix, values] of prefixes) {
    // The storage extensions use accountName before any service URI, and it always means port 443.
    const named = values.accountName !== undefined;
    const account = /^[a-z0-9]{3,24}$/.test(values.accountName ?? '') ? values.accountName : undefined;
    const blob = named ? account : values.blobServiceUri !== undefined ? serviceUri('blob').exec(values.blobServiceUri)?.[1]
      : serviceUri('blob').exec(values.serviceUri ?? '')?.[1];
    const queue = named ? account : serviceUri('queue').exec(values.queueServiceUri ?? '')?.[1];
    const unset = named ? [`${prefix}__accountName`] : [];
    if (deployed(blob)) connections.push({ prefix, surface: 'blob', account: blob, unset,
      settings: [`${prefix}__blobServiceUri`, ...(values.serviceUri !== undefined ? [`${prefix}__serviceUri`] : [])] });
    if (deployed(queue)) connections.push({ prefix, surface: 'queue', account: queue, unset, settings: [`${prefix}__queueServiceUri`] });
  }
  assert.ok(connections.length <= 32, 'At most 32 storage connections per Function App are served');
  return connections;
}

// The host reads connection <name> from <name> or AzureWebJobs<name>, and an empty name means its default connection.
function reachable(set, connection, fallback) {
  const name = String(connection ?? '').trim() || fallback;
  return set.has(name.toLowerCase()) || set.has(`azurewebjobs${name.toLowerCase()}`);
}

function storageSurface(type, direction) {
  if (type === 'queuetrigger' || (type === 'queue' && direction === 'out')) return 'queue';
  if (type === 'blobtrigger' || type === 'blob') return 'blob';
  return undefined;
}

/**
 * Reasons why a discovered function's trigger or storage binding cannot be served in this platform.
 * connections lists the connection prefixes the worker can reach: { blob, queue, serviceBus }.
 */
export function nativeTriggerProblems(functions, connections) {
  const sets = Object.fromEntries(['blob', 'queue', 'serviceBus'].map(key => [key, new Set((connections?.[key] ?? []).map(value => String(value).toLowerCase()))]));
  const problems = [];
  for (const fn of Array.isArray(functions) ? functions : []) {
    const name = String(fn?.name ?? '').slice(0, 128);
    const bindings = Array.isArray(fn?.config?.bindings) ? fn.config.bindings : [];
    for (const binding of bindings) {
      const type = String(binding?.type ?? '').toLowerCase();
      const label = String(binding?.type ?? '').slice(0, 64);
      const surface = storageSurface(type, String(binding?.direction ?? '').toLowerCase());
      if (type === 'blobtrigger' && String(binding.source ?? '').toLowerCase() === 'eventgrid') {
        problems.push({ functionName: name, reason: `${label} with source EventGrid is not delivered; use the default polling source` });
      } else if (surface) {
        if (!reachable(sets[surface], binding.connection, 'AzureWebJobsStorage')) problems.push({ functionName: name, reason: `${label} connection ${String(binding.connection || 'AzureWebJobsStorage').slice(0, 80)} does not name an identity-based ${surface} endpoint of a storage account deployed in the app's subscription` });
      } else if (type === 'servicebustrigger' || type === 'servicebus') {
        if (!reachable(sets.serviceBus, binding.connection, 'AzureWebJobsServiceBus')) problems.push({ functionName: name, reason: `${label} needs an AMQP listener for its namespace, which this process does not run` });
      } else if (['eventhubtrigger', 'cosmosdbtrigger'].includes(type)) {
        problems.push({ functionName: name, reason: `${label} is not delivered to native workers` });
      }
    }
  }
  return problems.slice(0, 100);
}
