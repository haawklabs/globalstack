import assert from 'node:assert/strict';
import { isIP } from 'node:net';
import { physicalDatabaseName } from './relational-backend-manager.mjs';
import { privateLinkPath } from './private-link-access.mjs';

const lower = value => String(value ?? '').toLowerCase();

function ipv4Number(value) {
  const address = String(value ?? '').replace(/^::ffff:/i, '');
  if (isIP(address) !== 4) return null;
  return address.split('.').reduce((number, octet) => number * 256 + Number(octet), 0);
}

function allowsSource(store, serverId, sourceIp, { platformWorkload = false } = {}) {
  const source = ipv4Number(sourceIp);
  if (source === null) return false;
  const prefix = `${lower(serverId)}/firewallrules/`;
  return [...store.resources.values()].some(resource => {
    if (lower(resource.type) !== 'microsoft.dbforpostgresql/flexibleservers/firewallrules'
      || !lower(resource.id).startsWith(prefix)) return false;
    const start = ipv4Number(resource.properties?.startIpAddress);
    const end = ipv4Number(resource.properties?.endIpAddress);
    // Azure's 0.0.0.0 rule allows connections from Azure services. Locally that is only a workload the
    // platform hosts (native Functions and Container Apps); host and external clients stay denied.
    if (start === 0 && end === 0) return platformWorkload;
    return start !== null && end !== null && start <= source && source <= end;
  });
}

export function createPostgresArmConnectionResolver({ store, backend, serverHost,
  mapDatabase = (server, database) => physicalDatabaseName('postgres', server, database),
  resolvePrincipal = null, resolveSource = source => source, platformWorkload = false, caller = null }) {
  assert.ok(store?.resources instanceof Map && backend?.host && backend?.port && backend?.user);
  assert.match(serverHost ?? '', /^[a-z0-9][a-z0-9-]{2,62}\.postgres\.database\.azure\.com$/);
  const name = serverHost.split('.')[0];
  return async ({ user, database, serverName, sourceIp, principalId, tenantId }) => {
    assert.equal(lower(serverName), lower(serverHost), 'PostgreSQL TLS server name does not match the deployed server');
    const servers = [...store.resources.values()].filter(resource =>
      lower(resource.type) === 'microsoft.dbforpostgresql/flexibleservers'
      && lower(resource.properties?.fullyQualifiedDomainName) === lower(serverHost));
    assert.equal(servers.length, 1, 'The declared PostgreSQL server must be deployed exactly once');
    const server = servers[0];
    assert.equal(server.properties?.authConfig?.activeDirectoryAuth, 'Enabled');
    assert.equal(server.properties?.authConfig?.passwordAuth, 'Disabled');
    // caller: the workload this gateway serves. Over Private Link the server firewall does not apply; otherwise
    // public network access must be enabled and the firewall must allow the workload's outbound address.
    const privatePath = caller && privateLinkPath(store, { callerResourceId: caller, targetResourceId: server.id, groupId: 'postgresqlServer', hostname: serverHost }).private;
    if (!privatePath) {
      assert.equal(server.properties?.network?.publicNetworkAccess, 'Enabled', 'PostgreSQL public network access is disabled');
      assert.ok(allowsSource(store, server.id, await resolveSource(sourceIp), { platformWorkload: platformWorkload === true }), 'PostgreSQL firewall denies this source');
    }
    const defaultDatabase = lower(database) === 'postgres';
    const db = defaultDatabase ? null : store.resources.get(`${lower(server.id)}/databases/${lower(database)}`);
    assert.ok(defaultDatabase || db && lower(db.type) === 'microsoft.dbforpostgresql/flexibleservers/databases',
      'PostgreSQL database is not deployed');
    const admin = store.resources.get(`${lower(server.id)}/administrators/${lower(principalId)}`);
    const isAdmin = admin && lower(admin.properties?.principalName) === lower(user)
      && lower(admin.properties?.tenantId) === lower(tenantId)
      && admin.properties?.principalType === 'ServicePrincipal';
    const identity = isAdmin ? { user: backend.user, password: backend.password }
      : await resolvePrincipal?.({ user, principalId, tenantId, serverId: server.id });
    assert.ok(identity?.user && identity?.password, 'PostgreSQL principal identity does not match');
    assert.equal(identity.user, isAdmin ? backend.user : user, 'PostgreSQL backend role does not match');
    return { host: backend.host, port: backend.port, user: identity.user, password: identity.password,
      database: defaultDatabase ? 'postgres' : mapDatabase(name, database), ssl: false };
  };
}
