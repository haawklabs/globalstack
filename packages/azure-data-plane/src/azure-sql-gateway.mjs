import { isSecret } from '../../core/src/local-keys.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, isIP } from 'node:net';
import { duplexPair } from 'node:stream';
import { createSecureContext, TLSSocket } from 'node:tls';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { microsoftEulas, requireMicrosoftEula } from './microsoft-eula.mjs';
import { requireFreeDisk } from './docker-workloads.mjs';
import { checkBridgePolicy } from './bridge-policy.mjs';
import { internalBridgeArgs, workloadOwnerArgs } from './workload-owner.mjs';
import { sqlServerImage } from './sql-server-image.mjs';
import { privateLinkPath } from './private-link-access.mjs';
import {
  MessageReader, buildLogin7, buildPrelogin, clientLogin, doneToken, encryption, errorToken, fedAuthInfoToken, negotiatedPacketSize,
  openEngineSession, packetType, packets, parseLogin7, parsePrelogin, parseTokens, preloginOption, rebuildRpcStatement, rebuildSqlBatch, rpcStatement, runBatch, sqlBatchText,
} from './tds-protocol.mjs';

export { sqlServerImage };
export const sqlAudiences = ['https://database.windows.net/', 'https://database.windows.net'];
const runDocker = promisify(execFile);
const systemDatabases = new Set(['master', 'model', 'msdb', 'tempdb']);
const lower = value => String(value ?? '').toLowerCase();
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const quoteName = name => `[${String(name).replaceAll(']', ']]')}]`;
const quoteText = text => `N'${String(text).replaceAll("'", "''")}'`;

// Azure SQL login error texts. Numbers and wording follow Azure documentation; states are not captured.
export const sqlErrors = {
  entraOnly: user => ({ number: 18456, state: 1, severity: 14,
    message: `Login failed for user '${user}'. Reason: Azure Active Directory only authentication is enabled. Please contact your system administrator.` }),
  loginFailed: user => ({ number: 18456, state: 1, severity: 14, message: `Login failed for user '${user}'.` }),
  publicDenied: () => ({ number: 47073, state: 1, severity: 14,
    message: 'Reason: An instance-specific error occurred while establishing a connection to SQL Server. Connection was denied since Deny Public Network Access is set to Yes (https://docs.microsoft.com/azure/azure-sql/database/connectivity-settings#deny-public-network-access). To connect to this server, use the Private Endpoint from inside your virtual network (https://docs.microsoft.com/azure/sql-database/sql-database-private-endpoint-overview#how-to-set-up-private-link-for-azure-sql-database).' }),
  firewall: (server, ip) => ({ number: 40615, state: 1, severity: 14,
    message: `Cannot open server '${server}' requested by the login. Client with IP address '${ip}' is not allowed to access the server.  To enable access, use the Azure Management Portal or run sp_set_firewall_rule on the master database to create a firewall rule for this IP address or address range.  It may take up to five minutes for this change to take effect.` }),
  databaseUnavailable: () => ({ number: 4060, state: 1, severity: 11, message: 'The local SQL database is not ready. Check the emulator log and try again.' }),
  databaseMissing: database => ({ number: 4060, state: 1, severity: 11, message: `Cannot open database "${database}" requested by the login. The login failed.` }),
  serverMissing: () => ({ number: 40532, state: 1, severity: 20, message: 'Cannot open server requested by the login. The login failed.' }),
};

function ipv4Number(value) {
  const address = String(value ?? '').replace(/^::ffff:/i, '');
  if (isIP(address) !== 4) return null;
  return address.split('.').reduce((number, octet) => number * 256 + Number(octet), 0);
}

// Effective Azure SQL server settings from the ARM store, including the administrators and Entra-only child resources.
export function sqlServerState(store, host) {
  if (!host) return null;
  const servers = [...store.resources.values()].filter(resource => lower(resource.type) === 'microsoft.sql/servers'
    && (lower(resource.properties?.fullyQualifiedDomainName) === lower(host) || [`${lower(resource.name)}.database.windows.net`, `${lower(resource.name)}.sql.localhost`].includes(lower(host))));
  if (servers.length !== 1) return null;
  const server = servers[0], id = lower(server.id);
  const child = path => store.resources.get(`${id}/${path}`)?.properties;
  const admin = child('administrators/activedirectory') ?? server.properties?.administrators ?? null;
  const entraOnly = child('azureadonlyauthentications/default')?.azureADOnlyAuthentication ?? server.properties?.administrators?.azureADOnlyAuthentication ?? false;
  return { server, id, name: server.name, admin, entraOnly: entraOnly === true,
    publicNetworkAccess: server.properties?.publicNetworkAccess ?? 'Enabled' };
}

// azureServices: the caller is an Azure-hosted workload served by this platform, so the 0.0.0.0 rule admits it.
export function sqlFirewallAllows(store, serverId, sourceIp, { azureServices = false } = {}) {
  const source = ipv4Number(sourceIp);
  if (source === null) return false;
  const prefix = `${lower(serverId)}/firewallrules/`;
  return [...store.resources.values()].some(resource => {
    if (lower(resource.type) !== 'microsoft.sql/servers/firewallrules' || !lower(resource.id).startsWith(prefix)) return false;
    const start = ipv4Number(resource.properties?.startIpAddress), end = ipv4Number(resource.properties?.endIpAddress);
    // 0.0.0.0 means "allow Azure services", not a local allow-all rule.
    if (start === 0 && end === 0) return azureServices;
    return start !== null && end !== null && start <= source && source <= end;
  });
}

export function sqlPrivateEndpointExists(store, serverId) {
  return [...store.resources.values()].some(resource => lower(resource.type) === 'microsoft.network/privateendpoints'
    && [...(resource.properties?.privateLinkServiceConnections ?? []), ...(resource.properties?.manualPrivateLinkServiceConnections ?? [])]
      .some(connection => lower(connection.properties?.privateLinkServiceId) === lower(serverId)
        && (connection.properties?.groupIds ?? ['sqlServer']).map(lower).includes('sqlserver')
        && (connection.properties?.privateLinkServiceConnectionState?.status ?? 'Approved') === 'Approved'));
}

// Resolves a display name used in CREATE USER ... FROM EXTERNAL PROVIDER to an Entra object ID.
export function resolveExternalPrincipal(store, name) {
  for (const resource of store.resources.values()) {
    const type = lower(resource.type);
    if (type === 'microsoft.managedidentity/userassignedidentities' && lower(resource.name) === lower(name) && uuid.test(resource.properties?.principalId ?? '')) {
      return { objectId: lower(resource.properties.principalId), clientId: lower(resource.properties.clientId) };
    }
    if (['microsoft.web/sites', 'microsoft.app/containerapps'].includes(type) && lower(resource.name) === lower(name) && uuid.test(resource.identity?.principalId ?? '')) {
      return { objectId: lower(resource.identity.principalId) };
    }
  }
  return null;
}

const externalUser = /^\s*CREATE\s+USER\s+(\[(?:[^\]]|\]\])+\]|"[^"]+"|[A-Za-z_][\w@$#-]*)\s+FROM\s+EXTERNAL\s+PROVIDER(?:\s+WITH\s+OBJECT_ID\s*=\s*'([0-9a-fA-F-]{36})')?\s*;?\s*$/i;
const unquote = name => name.startsWith('[') ? name.slice(1, -1).replaceAll(']]', ']') : name.startsWith('"') ? name.slice(1, -1) : name;

// One SQL Server container per Azure SQL logical server. Entra principals map to engine logins named after their object ID.
export class AzureSqlEngines {
  constructor({ image = sqlServerImage, label = 'globalstack.engine=azure-sql', memory = '2g', directory = null, start } = {}) {
    this.image = image; this.label = label; this.memory = memory; this.directory = directory;
    this.engines = new Map();
    this.operations = new Map();
    this.databases = new Map();
    this.dirty = new Set();
    this.retiring = new Map();
    this.cleanups = new Map();
    this.shutdown = new AbortController();
    this.startEngine = start ?? (id => this.startContainer(id));
  }

  async startContainer(serverId) {
    requireMicrosoftEula([microsoftEulas.sqlServer]);
    if (this.directory) {
      await requireFreeDisk(this.directory);
      await checkBridgePolicy();
    }
    this.shutdown.signal.throwIfAborted();
    await this.cleanups.get(serverId)?.();
    const serverName = serverId.split('/').at(-1);
    const name = `gs-sql-${lower(serverName).replace(/[^a-z0-9-]/g, '').slice(0, 30)}-${randomBytes(6).toString('hex')}`;
    const password = `Gs${randomBytes(18).toString('hex')}!`;
    const network = this.directory ? `${name}-net` : null;
    const docker = async (args, env) => (await runDocker('docker', args, { env, timeout: 30000, maxBuffer: 16384 })).stdout.trim();
    const remove = async (args, missing) => {
      try { await docker(args); }
      catch (error) {
        if (!String(error.stderr ?? '').includes(missing)) throw new Error('Could not remove the SQL backend.');
      }
    };
    const stop = async () => {
      await remove(['rm', '-fv', name], 'No such container');
      if (network) await remove(['network', 'rm', network], 'not found');
      this.cleanups.delete(serverId);
    };
    this.cleanups.set(serverId, stop);
    try {
      if (network) await docker(['network', 'create', ...internalBridgeArgs(), ...workloadOwnerArgs(), network]);
      this.shutdown.signal.throwIfAborted();
      await docker(['run', '-d', '--rm', '--pull', 'never', '--name', name, '--label', this.label, ...workloadOwnerArgs(),
        // The SQL Server binary carries this capability and does not start without it.
        '--memory', this.memory, '--pids-limit', '512', '--cap-drop', 'ALL', '--cap-add', 'NET_BIND_SERVICE', '--security-opt', 'no-new-privileges',
        '-e', 'ACCEPT_EULA=Y', '-e', 'MSSQL_SA_PASSWORD', '-e', 'MSSQL_PID=Developer',
        ...(network ? ['--network', network] : ['-p', '127.0.0.1::1433']), this.image],
      { ...process.env, MSSQL_SA_PASSWORD: password });
      this.shutdown.signal.throwIfAborted();
      const host = network
        ? await docker(['inspect', '--format', `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`, name])
        : '127.0.0.1';
      const port = network ? 1433
        : Number(await docker(['inspect', '--format', '{{(index (index .NetworkSettings.Ports "1433/tcp") 0).HostPort}}', name]));
      if (isIP(host) !== 4 || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid SQL engine address.');
      return { container: name, host, port, user: 'sa', password, stop };
    } catch (error) {
      await stop();
      this.shutdown.signal.throwIfAborted();
      const reason = String(error.stderr || error.message).trim().slice(0, 300);
      throw new Error(`Could not start the SQL backend. Check Docker and the pinned SQL Server image. ${reason}`);
    }
  }

  engine(serverId) {
    const key = lower(serverId);
    const { signal } = this.shutdown;
    if (signal.aborted) return Promise.reject(signal.reason);
    if (this.retiring.has(key)) {
      const pending = this.stop(key), retirement = this.retiring.get(key);
      return pending.then(() => {
        if (retirement.deletionRequested) throw new Error('The SQL server was deleted.');
        return this.engine(key);
      });
    }
    if (!this.engines.has(key)) {
      const ready = (async () => {
        const engine = await this.startEngine(key);
        const deadline = Date.now() + 90000;
        try {
          for (;;) {
            signal.throwIfAborted();
            try { await this.admin(engine, 'master', 'SELECT 1'); break; }
            catch (error) { if (Date.now() >= deadline) throw error; }
            await delay(1000, undefined, { signal });
          }
          signal.throwIfAborted();
          return engine;
        } catch (error) {
          await engine.stop?.();
          throw signal.aborted ? signal.reason : error;
        }
      })();
      ready.catch(() => this.engines.delete(key));
      this.engines.set(key, ready);
    }
    return this.engines.get(key);
  }

  async admin(engine, database, text) {
    const session = await openEngineSession({ host: engine.host, port: engine.port, login: clientLogin({ userName: engine.user, password: engine.password, database }) });
    const timeout = setTimeout(() => session.socket.destroy(new Error('SQL management query timed out.')), 10000);
    try {
      if (!session.ok) throw new Error(session.errors.map(error => error.message).join('; ') || 'Engine login failed');
      return await runBatch(session, text);
    } finally { clearTimeout(timeout); session.socket.destroy(); }
  }

  async ensureDatabase(serverId, databaseName) {
    if (systemDatabases.has(lower(databaseName))) throw new Error('A SQL database cannot use a system database name.');
    const engine = await this.engine(serverId);
    await this.admin(engine, 'master', `IF DB_ID(${quoteText(databaseName)}) IS NULL CREATE DATABASE ${quoteName(databaseName)}`);
  }

  async dropDatabase(serverId, databaseName) {
    const key = lower(serverId);
    if (this.retiring.has(key)) return;
    const engine = await this.engines.get(key);
    if (!engine) return;
    await this.admin(engine, 'master', `IF DB_ID(${quoteText(databaseName)}) IS NOT NULL BEGIN ALTER DATABASE ${quoteName(databaseName)} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${quoteName(databaseName)}; END`);
  }

  // Engine login standing in for an Entra principal. Its password is derived from the engine's own secret.
  entraCredentials(engine, objectId) {
    assert.match(objectId, uuid);
    return { user: `entra_${lower(objectId)}`, password: `Gs${createHmac('sha256', engine.password).update(lower(objectId)).digest('hex').slice(0, 48)}!` };
  }

  async ensureEntraLogin(serverId, objectId) {
    const engine = await this.engine(serverId);
    const { user, password } = this.entraCredentials(engine, objectId);
    await this.admin(engine, 'master', `IF SUSER_ID(${quoteText(user)}) IS NULL CREATE LOGIN ${quoteName(user)} WITH PASSWORD = ${quoteText(password)}, CHECK_POLICY = OFF`);
    return user;
  }

  // A server deletion and its database operations share one queue.
  enqueue(serverId, action) {
    const pending = (this.operations.get(serverId) ?? Promise.resolve()).catch(() => {}).then(() => {
      this.shutdown.signal.throwIfAborted();
      return action();
    });
    this.operations.set(serverId, pending);
    const done = () => { if (this.operations.get(serverId) === pending) this.operations.delete(serverId); };
    pending.then(done, done);
    return pending;
  }

  sync(resource) {
    if (lower(resource.type) !== 'microsoft.sql/servers/databases') return Promise.resolve();
    const id = lower(resource.id), serverId = id.split('/').slice(0, -2).join('/');
    const database = id.split('/').at(-1);
    if (database === 'master') return Promise.resolve();
    const pending = this.enqueue(serverId, async () => {
      if (this.dirty.has(id)) {
        await this.dropDatabase(serverId, database);
        this.dirty.delete(id);
      }
      await this.ensureDatabase(serverId, database);
    });
    this.databases.set(id, pending);
    pending.catch(() => {
      if (this.databases.get(id) === pending) this.databases.delete(id);
    });
    return pending;
  }

  async ready(resource) {
    this.shutdown.signal.throwIfAborted();
    const id = lower(resource.id);
    if (lower(resource.type) === 'microsoft.sql/servers') return this.operations.get(id);
    let pending;
    do {
      pending = this.databases.get(id) ?? this.sync(resource);
      await pending;
    } while (this.databases.has(id) && this.databases.get(id) !== pending);
  }

  unsync(resource) {
    const type = lower(resource.type), id = lower(resource.id);
    if (type === 'microsoft.sql/servers') {
      const retirement = this.retiring.get(id);
      if (retirement) retirement.deletionRequested = true;
      for (const key of this.databases.keys()) if (key.startsWith(id + '/')) this.databases.delete(key);
      return this.enqueue(id, () => this.stop(id));
    }
    if (type !== 'microsoft.sql/servers/databases') return Promise.resolve();
    this.databases.delete(id);
    const parts = id.split('/'), database = parts.pop(), serverId = parts.slice(0, -1).join('/');
    if (systemDatabases.has(database)) return Promise.resolve();
    return this.enqueue(serverId, async () => {
      this.dirty.add(id);
      await this.dropDatabase(serverId, database);
      this.dirty.delete(id);
    });
  }

  stop(serverId) {
    const key = lower(serverId);
    const current = this.retiring.get(key);
    if (current) return current.pending;
    const pending = (async () => {
      const engine = await this.engines.get(key)?.catch(() => null);
      const cleanup = this.cleanups.get(key);
      if (cleanup) await cleanup();
      else await engine?.stop?.();
      this.engines.delete(key);
      for (const id of this.dirty) if (id.startsWith(key + '/')) this.dirty.delete(id);
    })();
    this.retiring.set(key, { pending, deletionRequested: false });
    // Keep the server marked for retirement while allowing another cleanup attempt.
    pending.then(() => this.retiring.delete(key), () => this.retiring.set(key, null));
    return pending;
  }

  dispose() {
    return this.disposal ??= this.disposeEngines();
  }

  async disposeEngines() {
    this.shutdown.abort(new Error('The SQL backend is stopping.'));
    await Promise.allSettled(this.operations.values());
    this.dirty.clear();
    const ids = new Set([...this.engines.keys(), ...this.cleanups.keys()]);
    const stopped = await Promise.allSettled([...ids].map(id => this.stop(id).catch(() => this.stop(id))));
    if (stopped.some(result => result.status === 'rejected')) throw new Error('SQL backend cleanup is incomplete.');
  }
}

function responseMessage(error, server) {
  return packets(packetType.response, Buffer.concat([errorToken({ ...error, server }), doneToken(0x0002)]));
}

// Injects the FEDAUTH feature acknowledgement into the engine's login response.
function withFedAuthAck(payload) {
  const { tokens } = parseTokens(payload);
  const ack = Buffer.from([0x02, 0, 0, 0, 0]);
  const parts = [];
  let acked = false;
  for (const token of tokens) {
    if (token.type === 0xae) { parts.push(token.raw.subarray(0, -1), ack, Buffer.from([0xff])); acked = true; continue; }
    if (token.type === 0xfd && !acked) { parts.push(Buffer.from([0xae]), ack, Buffer.from([0xff])); acked = true; }
    parts.push(token.raw);
  }
  return Buffer.concat(parts);
}

async function negotiateLegacyTls(raw, reader, secureContext) {
  const [inner, outer] = duplexPair();
  raw.once('close', () => { outer.destroy(); inner.destroy(); });
  const tls = new TLSSocket(inner, { isServer: true, secureContext });
  let secured = false;
  const secure = new Promise((resolve, reject) => { tls.once('secure', () => { secured = true; resolve(); }); tls.once('error', reject); });
  secure.catch(() => {});
  let pending = [];
  outer.on('data', chunk => pending.push(chunk));
  while (!secured) {
    const message = await reader.read();
    if (message.type !== packetType.prelogin) throw new Error('Expected TLS handshake in PRELOGIN');
    outer.write(message.payload);
    await new Promise(done => setTimeout(done, 25));
    if (pending.length) { raw.write(packets(packetType.prelogin, Buffer.concat(pending))); pending = []; }
    if (secured) break;
  }
  await secure;
  outer.removeAllListeners('data');
  const leftover = reader.detach();
  if (leftover.length) outer.write(leftover);
  raw.pipe(outer); outer.pipe(raw);
  return tls;
}

// TDS gateway for {server}.database.windows.net. It terminates TLS, enforces Azure network and Entra-only rules,
// validates FEDAUTH access tokens, and logs in to the server's local engine as the mapped login.
// caller: the workload a per-app gateway serves; its connections bypass the public checks when it has a Private Link path.
export function createAzureSqlGateway({ store, engines, tls, trust, trusts = trust ? [trust] : [], accepting = () => true, access = 'public', observe = () => {}, hostOverride = null, azureServices = false, caller = null }) {
  assert.ok(store?.resources instanceof Map && engines && tls?.key && tls?.cert && trusts.length && trusts.every(item => item.jwks));
  assert.ok(['public', 'private'].includes(access));
  const legacyContext = createSecureContext({ ...tls, maxVersion: 'TLSv1.2' });
  const strictContext = createSecureContext({ ...tls, ALPNProtocols: ['tds/8.0'] });
  const verifiers = trusts.map(item => ({ trust: item, jwks: createLocalJWKSet(item.jwks) }));
  const sockets = new Set();

  async function principalFromToken(token) {
    for (const { trust, jwks } of verifiers) {
      try {
        const { payload } = await jwtVerify(token, jwks, { issuer: trust.issuer, audience: sqlAudiences, algorithms: ['RS256'] });
        assert.equal(lower(payload.tid), lower(trust.tenantId));
        assert.match(payload.oid ?? '', uuid);
        return { tenantId: trust.tenantId, objectId: lower(payload.oid), appId: lower(payload.appid ?? payload.azp) };
      } catch {}
    }
    throw new Error('Invalid SQL access token.');
  }

  async function handle(raw, loginTimer) {
    const peek = await new Promise(resolve => { raw.once('readable', () => resolve(raw.read(1))); raw.once('close', () => resolve(null)); });
    if (!peek) throw new Error('Connection closed');
    raw.unshift(peek);
    let stream, sni;
    if (peek[0] === 0x16) {
      stream = new TLSSocket(raw, { isServer: true, secureContext: strictContext, ALPNProtocols: ['tds/8.0'] });
      await new Promise((resolve, reject) => { stream.once('secure', resolve); stream.once('error', reject); });
      sni = stream.servername;
    }
    let reader = new MessageReader(stream ?? raw);
    const prelogin = await reader.read();
    if (prelogin.type !== packetType.prelogin) throw new Error('Expected PRELOGIN');
    const options = parsePrelogin(prelogin.payload);
    const requested = options.get(preloginOption.encryption)?.[0] ?? encryption.off;
    const reply = [[preloginOption.version, Buffer.from([0x0c, 0x00, 0x10, 0x04, 0x00, 0x00])],
      [preloginOption.encryption, Buffer.from([stream ? encryption.notSupported : encryption.on])],
      [preloginOption.instOpt, Buffer.from([0])], [preloginOption.threadId, Buffer.alloc(0)], [preloginOption.mars, Buffer.from([0])],
      ...(options.has(preloginOption.fedAuthRequired) ? [[preloginOption.fedAuthRequired, Buffer.from([0x01])]] : [])];
    (stream ?? raw).write(packets(packetType.prelogin, buildPrelogin(reply)));
    if (!stream) {
      if (requested === encryption.notSupported) throw new Error('Azure SQL requires encryption');
      stream = await negotiateLegacyTls(raw, reader, legacyContext);
      sni = stream.servername;
      reader = new MessageReader(stream);
    }
    const loginMessage = await reader.read();
    if (loginMessage.type !== packetType.login7) throw new Error('Expected LOGIN7');
    const login = parseLogin7(loginMessage.payload);
    const [user, suffix] = login.userName.split('@');
    const namedHost = sni || login.serverName;
    const routedByUser = !hostOverride && (!namedHost || isIP(namedHost)) && /^[a-z0-9-]+$/i.test(suffix ?? '');
    const host = lower(hostOverride ?? (routedByUser ? `${suffix}.sql.localhost` : namedHost));
    const fail = (error, outcome) => { observe({ surface: 'azure-sql', outcome, number: error.number }); stream.end(responseMessage(error, host.split('.')[0])); };
    const state = sqlServerState(store, host);
    if (!state) return fail(sqlErrors.serverMissing(), 'server-missing');
    const networkAllowed = (settings = state) => {
      const privatePath = access === 'public' && caller
        && privateLinkPath(store, { callerResourceId: caller, targetResourceId: state.id, groupId: 'sqlServer', hostname: host }).private;
      if (access === 'public' && !privatePath) {
        if (lower(settings.publicNetworkAccess) === 'disabled') return fail(sqlErrors.publicDenied(), 'public-denied');
        if (!sqlFirewallAllows(store, state.id, raw.remoteAddress, { azureServices })) {
          return fail(sqlErrors.firewall(state.name, String(raw.remoteAddress).replace(/^::ffff:/, '')), 'firewall-denied');
        }
      } else if (access !== 'public' && !sqlPrivateEndpointExists(store, state.id)) {
        raw.destroy();
        return false;
      }
      return true;
    };
    if (!networkAllowed()) return;
    let principal = null, display = login.userName;
    if (login.fedAuth) {
      display = '<token-identified principal>';
      let token = login.fedAuth.token;
      if (login.fedAuth.library !== 0x01) {
        stream.write(packets(packetType.response, Buffer.concat([fedAuthInfoToken({
          stsUrl: `https://login.microsoftonline.com/${trusts[0].tenantId}`, spn: 'https://database.windows.net/' }), doneToken(0)])));
        const message = await reader.read();
        if (message.type !== packetType.fedAuthToken) throw new Error('Expected FEDAUTH_TOKEN');
        token = message.payload.subarray(8, 8 + message.payload.readUInt32LE(4)).toString('utf16le');
      }
      try { principal = await principalFromToken(token); } catch { return fail(sqlErrors.loginFailed(display), 'token-rejected'); }
    } else if (state.entraOnly) {
      return fail(sqlErrors.entraOnly(login.userName), 'entra-only');
    }
    const database = login.database || 'master';
    const databaseId = `${state.id}/databases/${lower(database)}`;
    const resource = store.resources.get(databaseId);
    const master = lower(database) === 'master';
    if (!master && !resource) return fail(sqlErrors.databaseMissing(database), 'database-missing');
    const userName = suffix && lower(suffix) === lower(state.name) && login.userName === `${user}@${suffix}` ? user : login.userName;
    const adminLogin = state.server.properties?.administratorLogin;
    const templateAdmin = Boolean(adminLogin && userName === adminLogin);
    if (!principal && (templateAdmin
      ? !isSecret(login.password, state.server.properties?.administratorLoginPassword)
      : /^(sa$|entra_)/i.test(userName))) return fail(sqlErrors.loginFailed(display), 'login-rejected');

    stream.pause();
    clearTimeout(loginTimer);
    const waiting = new AbortController();
    raw.once('close', () => waiting.abort());
    let engine;
    try {
      engine = await Promise.race([
        (async () => {
          await engines.ready(master ? state.server : resource);
          if (store.resources.get(state.id) !== state.server || !master && store.resources.get(databaseId) !== resource) {
            throw new Error('SQL resources changed during login.');
          }
          waiting.signal.throwIfAborted();
          return engines.engine(state.id);
        })(),
        delay(150000, undefined, { signal: waiting.signal, ref: false }).then(() => { throw new Error('SQL readiness timed out.'); }),
      ]);
    } catch {
      if (!raw.destroyed) return fail(sqlErrors.databaseUnavailable(), 'database-unavailable');
      return;
    } finally { waiting.abort(); }
    let credentials;
    if (principal) {
      const sid = lower(state.admin?.sid);
      const isAdmin = state.admin && lower(state.admin.tenantId ?? principal.tenantId) === lower(principal.tenantId) && sid && [principal.objectId, principal.appId].includes(sid);
      credentials = isAdmin ? { user: engine.user, password: engine.password } : engines.entraCredentials(engine, principal.objectId);
    } else {
      credentials = templateAdmin ? { user: engine.user, password: engine.password } : { user: userName, password: login.password };
    }
    const session = await openEngineSession({ host: engine.host, port: engine.port,
      login: buildLogin7(login, { userName: credentials.user, password: credentials.password, database }) });
    const current = sqlServerState(store, host);
    if (raw.destroyed || current?.server !== state.server || current.admin !== state.admin
      || !master && store.resources.get(databaseId) !== resource) {
      session.socket.destroy();
      if (!raw.destroyed) return fail(sqlErrors.databaseUnavailable(), 'database-unavailable');
      return;
    }
    if (!networkAllowed(current)) return session.socket.destroy();
    if (!principal && current.entraOnly) {
      session.socket.destroy();
      return fail(sqlErrors.entraOnly(display), 'entra-only');
    }
    if (!principal && templateAdmin && (current.server.properties.administratorLogin !== adminLogin
      || !isSecret(login.password, current.server.properties.administratorLoginPassword))) {
      session.socket.destroy();
      return fail(sqlErrors.loginFailed(display), 'login-rejected');
    }
    if (!session.ok) {
      session.socket.destroy();
      return fail(principal || credentials.user === engine.user ? sqlErrors.loginFailed(display) : session.errors[0] ?? sqlErrors.loginFailed(display), 'engine-login-failed');
    }
    const packetSize = negotiatedPacketSize(session.tokens);
    stream.write(packets(packetType.response, login.fedAuth ? withFedAuthAck(session.response.payload) : session.response.payload, packetSize));
    observe({ surface: 'azure-sql', outcome: 'connected', database, principal: principal?.objectId ?? null });
    pipeSession({ client: stream, clientReader: reader, session, state, engines, store, packetSize });
    stream.resume();
  }

  const server = createServer(raw => {
    if (!accepting()) return raw.destroy();
    sockets.add(raw);
    const loginTimer = setTimeout(() => raw.destroy(), 30000);
    raw.once('close', () => { sockets.delete(raw); clearTimeout(loginTimer); });
    raw.setNoDelay(true);
    raw.on('error', () => {});
    handle(raw, loginTimer).catch(error => { observe({ surface: 'azure-sql', outcome: 'rejected', reason: error.message }); raw.destroy(); });
  });
  server.maxConnections = 64;
  server.closeAllConnections = () => { for (const socket of sockets) socket.destroy(); };
  return server;
}

// Forwards client messages to the engine in order, rewriting CREATE USER ... FROM EXTERNAL PROVIDER.
function pipeSession({ client, clientReader, session, state, engines, store, packetSize }) {
  const backend = session.socket;
  const leftover = session.reader.detach();
  if (leftover.length) client.write(leftover);
  backend.pipe(client);
  const closed = new AbortController();
  backend.on('close', () => { closed.abort(); client.destroy(); });
  client.on('close', () => backend.destroy());
  client.on('error', () => backend.destroy());
  (async () => {
    for (;;) {
      const message = await clientReader.read();
      const rpc = message.type === packetType.rpc ? rpcStatement(message.payload) : null;
      const text = message.type === packetType.sqlBatch ? sqlBatchText(message.payload) : rpc?.text;
      const match = text === undefined ? null : externalUser.exec(text);
      if (!match) {
        for (const packet of message.packets) if (!backend.write(packet.raw)) {
          client.pause();
          await once(backend, 'drain', { signal: closed.signal });
          client.resume();
        }
        continue;
      }
      const name = unquote(match[1]);
      const principal = match[2] ? { objectId: lower(match[2]) } : resolveExternalPrincipal(store, name);
      const rewritten = principal
        ? `CREATE USER ${quoteName(name)} FOR LOGIN ${quoteName(await engines.ensureEntraLogin(state.id, principal.objectId))}`
        : `RAISERROR(${quoteText(`Principal '${name}' could not be found or this principal type is not supported.`)}, 16, 1)`;
      backend.write(rpc ? packets(packetType.rpc, rebuildRpcStatement(message.payload, rewritten, rpc.collation), packetSize)
        : packets(packetType.sqlBatch, rebuildSqlBatch(message.payload, rewritten), packetSize));
    }
  })().catch(() => { client.destroy(); backend.destroy(); });
}
