// Keep implicit apex records out of the ARM inventory and persisted user records.
function apex(zone, kind) {
  const servers = zone.properties.nameServers;
  const settings = kind === 'NS'
    ? { TTL: 172800, NSRecords: servers.map(nsdname => ({ nsdname })) }
    : { TTL: 3600, SOARecord: { host: servers[0], email: 'azuredns-hostmaster.microsoft.com',
      serialNumber: 1, refreshTime: 3600, retryTime: 300, expireTime: 2419200, minimumTTL: 300 } };
  return { id: `${zone.id}/${kind}/@`, type: `Microsoft.Network/dnsZones/${kind}`, name: '@',
    properties: { fqdn: zone.name + '.', ...settings } };
}

function records(store, zone, kind) {
  const prefix = zone.id.toLowerCase() + '/';
  const sets = new Map();
  for (const type of ['NS', 'SOA']) {
    if (!kind || kind === type) sets.set(type.toLowerCase() + '/@', apex(zone, type));
  }
  const groupPrefix = prefix.slice(0, prefix.indexOf('/providers/') + '/providers/'.length);
  const ids = store.resources.groupKeys?.(groupPrefix) ?? store.resources.keys();
  for (const id of ids) {
    if (!id.startsWith(prefix)) continue;
    const key = id.slice(prefix.length);
    const parts = key.split('/');
    if (parts.length !== 2 || (kind && parts[0] !== kind.toLowerCase())) continue;
    const resource = store.resources.get(id);
    sets.set(key, { ...resource, name: resource.id.split('/').at(-1) });
  }
  return sets;
}

// Track the just-deleted generation only. Recreating the zone replaces its timestamp object.
// The provider returned NotFound immediately after deletion. Bound this transient
// distinction locally, without assuming an Azure completion time.
const deletionWindowMs = 60_000;
const deleting = new WeakMap();

function dnsGroup(store, route) {
  const id = `/subscriptions/${route.subscriptionId}/resourceGroups/${route.resourceGroupName}`;
  return store.resourceGroups.get(id.toLowerCase());
}

export function markDnsDeletion(store, route, deleted) {
  const group = dnsGroup(store, route);
  if (!group) return;
  const generation = store.resourceTimes.get(`${group.id}/providers/Microsoft.Network/${route.typePath}`.toLowerCase());
  if (!generation) return;
  if (deleted) {
    if (!deleting.has(group)) deleting.set(group, new WeakMap());
    deleting.get(group).set(generation, store.clock.now() + deletionWindowMs);
  } else {
    deleting.get(group)?.delete(generation);
  }
}

function missing(code, message) {
  return { status: 404, body: { error: { code, message } } };
}

export function publicDnsRead(store, route) {
  const [zones, name, child, record, extra] = route.typePath.split('/');
  if (!name || extra !== undefined || zones.toLowerCase() !== 'dnszones') return null;
  const kind = child?.toUpperCase();
  if (kind && !['A', 'AAAA', 'CAA', 'CNAME', 'MX', 'NS', 'PTR', 'SOA', 'SRV', 'TXT', 'RECORDSETS'].includes(kind)) return null;
  if (kind === 'RECORDSETS' && record) return null;
  const group = dnsGroup(store, route);
  if (!group) return missing('ResourceGroupNotFound', `Resource group '${route.resourceGroupName}' could not be found.`);
  const zone = store.getResource({ ...route, typePath: zones + '/' + name });
  if (!zone) {
    const id = `${group.id}/providers/Microsoft.Network/dnsZones/${name}`.toLowerCase();
    const until = deleting.get(group)?.get(store.resourceTimes.get(id));
    if (until > store.clock.now()) return missing('NotFound', 'The DNS zone was not found.');
    if (child) return missing('ParentResourceNotFound', `The parent DNS zone '${name}' was not found.`);
    return null;
  }
  if (!kind) {
    zone.properties.numberOfRecordSets = records(store, zone).size;
    return { status: 200, body: zone };
  }
  if (!record) {
    const sets = records(store, zone, kind === 'RECORDSETS' ? null : kind);
    return { status: 200, body: { value: [...sets.values()] } };
  }
  const stored = store.getResource(route);
  if (stored) return { status: 200, body: stored };
  if (record === '@' && ['NS', 'SOA'].includes(kind)) return { status: 200, body: apex(zone, kind) };
  return missing('NotFound', `The record set '${record}' was not found in DNS zone '${name}'.`);
}
