import { isSecret } from '../../core/src/local-keys.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { createServer, isIP } from 'node:net';
import { duplexPair } from 'node:stream';
import { createSecureContext, TLSSocket } from 'node:tls';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { microsoftEulas, requireMicrosoftEula } from './microsoft-eula.mjs';
import { sqlServerImage } from './sql-server-image.mjs';
import { privateLinkPath } from './private-link-access.mjs';
import {
  MessageReader, buildLogin7, buildPrelogin, clientLogin, doneToken, encryption, errorToken, fedAuthInfoToken, negotiatedPacketSize,
  openEngineSession, packetType, packets, parseLogin7, parsePrelogin, parseTokens, preloginOption, rebuildRpcStatement, rebuildSqlBatch, rpcStatement, runBatch, sqlBatchText,
} from './tds-protocol.mjs';

export { sqlServerImage };
export const sqlAudiences = ['https://database.windows.net/', 'https://database.windows.net'];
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
  const servers = [...store.resources.values()].filter(resource => lower(resource.type) === 'microsoft.sql/servers'
    && (lower(resource.properties?.fullyQualifiedDomainName) === lower(host) || `${lower(resource.name)}.database.windows.net` === lower(host)));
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
  constructor({ image = sqlServerImage, label = 'globalstack.engine=azure-sql', memory = '2g', start } = {}) {
    this.image = image; this.label = label; this.memory = memory; this.engines = new Map(); this.startEngine = start ?? (name => this.startContainer(name));
  }

  async startContainer(serverName) {
    requireMicrosoftEula([microsoftEulas.sqlServer]);
    const name = `gs-sql-${lower(serverName).replace(/[^a-z0-9-]/g, '').slice(0, 30)}-${randomBytes(3).toString('hex')}`;
    const password = `Gs${randomBytes(18).toString('hex')}!`;
    execFileSync('docker', ['run', '-d', '--rm', '--name', name, '--label', this.label, '--memory', this.memory, '-e', 'ACCEPT_EULA=Y',
      '-e', 'MSSQL_SA_PASSWORD', '-e', 'MSSQL_PID=Developer', '-p', '127.0.0.1::1433', this.image],
    { env: { ...process.env, MSSQL_SA_PASSWORD: password }, stdio: 'ignore', timeout: 120000 });
    const port = Number(JSON.parse(execFileSync('docker', ['inspect', name], { encoding: 'utf8' }))[0].NetworkSettings.Ports['1433/tcp'][0].HostPort);
    return { container: name, host: '127.0.0.1', port, user: 'sa', password, stop: () => { try { execFileSync('docker', ['rm', '-f', name], { stdio: 'ignore', timeout: 60000 }); } catch {} } };
  }

  engine(serverName) {
    const key = lower(serverName);
    if (!this.engines.has(key)) {
      const ready = (async () => {
        const engine = await this.startEngine(key);
        const deadline = Date.now() + 120000;
        for (;;) {
          try {
            await this.admin(engine, 'master', 'SELECT 1');
            return engine;
          } catch (error) {
            if (Date.now() > deadline) { engine.stop?.(); throw error; }
            await new Promise(done => setTimeout(done, 1000));
          }
        }
      })();
      ready.catch(() => this.engines.delete(key));
      this.engines.set(key, ready);
    }
    return this.engines.get(key);
  }

  async admin(engine, database, text) {
    const session = await openEngineSession({ host: engine.host, port: engine.port, login: clientLogin({ userName: engine.user, password: engine.password, database }) });
    try {
      if (!session.ok) throw new Error(session.errors.map(error => error.message).join('; ') || 'Engine login failed');
      return await runBatch(session, text);
    } finally { session.socket.destroy(); }
  }

  async ensureDatabase(serverName, databaseName) {
    const engine = await this.engine(serverName);
    await this.admin(engine, 'master', `IF DB_ID(${quoteText(databaseName)}) IS NULL CREATE DATABASE ${quoteName(databaseName)}`);
  }

  async dropDatabase(serverName, databaseName) {
    const engine = await this.engines.get(lower(serverName));
    if (!engine) return;
    await this.admin(engine, 'master', `IF DB_ID(${quoteText(databaseName)}) IS NOT NULL BEGIN ALTER DATABASE ${quoteName(databaseName)} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${quoteName(databaseName)}; END`);
  }

  // Engine login standing in for an Entra principal. Its password is derived from the engine's own secret.
  entraCredentials(engine, objectId) {
    assert.match(objectId, uuid);
    return { user: `entra_${lower(objectId)}`, password: `Gs${createHmac('sha256', engine.password).update(lower(objectId)).digest('hex').slice(0, 48)}!` };
  }

  async ensureEntraLogin(serverName, objectId) {
    const engine = await this.engine(serverName);
    const { user, password } = this.entraCredentials(engine, objectId);
    await this.admin(engine, 'master', `IF SUSER_ID(${quoteText(user)}) IS NULL CREATE LOGIN ${quoteName(user)} WITH PASSWORD = ${quoteText(password)}, CHECK_POLICY = OFF`);
    return user;
  }

  sync(resource) {
    const type = lower(resource.type);
    if (type === 'microsoft.sql/servers/databases') {
      const [server, database] = String(resource.id).split('/').slice(-3).filter((_, index) => index !== 1);
      if (lower(database) === 'master') return Promise.resolve();
      return this.ensureDatabase(server, database);
    }
    return Promise.resolve();
  }

  unsync(resource) {
    const type = lower(resource?.type);
    const parts = String(resource?.id ?? '').split('/');
    if (type === 'microsoft.sql/servers/databases') return this.dropDatabase(parts.at(-3), parts.at(-1));
    if (type === 'microsoft.sql/servers') return this.stop(parts.at(-1));
    return Promise.resolve();
  }

  async stop(serverName) {
    const key = lower(serverName), pending = this.engines.get(key);
    this.engines.delete(key);
    try { (await pending)?.stop?.(); } catch {}
  }

  async dispose() { await Promise.all([...this.engines.keys()].map(name => this.stop(name))); }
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
export function createAzureSqlGateway({ store, engines, tls, trust, access = 'public', observe = () => {}, hostOverride = null, azureServices = false, caller = null }) {
  assert.ok(store?.resources instanceof Map && engines && tls?.key && tls?.cert && trust?.jwks);
  assert.ok(['public', 'private'].includes(access));
  const legacyContext = createSecureContext({ ...tls, maxVersion: 'TLSv1.2' });
  const strictContext = createSecureContext({ ...tls, ALPNProtocols: ['tds/8.0'] });
  const jwks = createLocalJWKSet(trust.jwks);
  const sockets = new Set();

  async function principalFromToken(token) {
    const { payload } = await jwtVerify(token, jwks, { issuer: trust.issuer, audience: sqlAudiences, algorithms: ['RS256'] });
    assert.equal(lower(payload.tid), lower(trust.tenantId));
    assert.match(payload.oid ?? '', uuid);
    return { objectId: lower(payload.oid), appId: lower(payload.appid ?? payload.azp) };
  }

  async function handle(raw) {
    const peek = await new Promise((resolve, reject) => { raw.once('readable', () => resolve(raw.read(1))); raw.once('error', reject); });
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
    const host = lower(hostOverride ?? sni ?? login.serverName);
    const fail = (error, outcome) => { observe({ surface: 'azure-sql', outcome, number: error.number }); stream.end(responseMessage(error, host.split('.')[0])); };
    const state = sqlServerState(store, host);
    if (!state) return fail(sqlErrors.serverMissing(), 'server-missing');
    const privatePath = access === 'public' && caller
      && privateLinkPath(store, { callerResourceId: caller, targetResourceId: state.id, groupId: 'sqlServer', hostname: host }).private;
    if (access === 'public' && !privatePath) {
      if (lower(state.publicNetworkAccess) === 'disabled') return fail(sqlErrors.publicDenied(), 'public-denied');
      if (!sqlFirewallAllows(store, state.id, raw.remoteAddress, { azureServices })) return fail(sqlErrors.firewall(state.name, String(raw.remoteAddress).replace(/^::ffff:/, '')), 'firewall-denied');
    } else if (access !== 'public' && !sqlPrivateEndpointExists(store, state.id)) {
      return raw.destroy();
    }
    let principal = null, display = login.userName;
    if (login.fedAuth) {
      display = '<token-identified principal>';
      let token = login.fedAuth.token;
      if (login.fedAuth.library !== 0x01) {
        stream.write(packets(packetType.response, Buffer.concat([fedAuthInfoToken({
          stsUrl: `https://login.microsoftonline.com/${trust.tenantId}`, spn: 'https://database.windows.net/' }), doneToken(0)])));
        const message = await reader.read();
        if (message.type !== packetType.fedAuthToken) throw new Error('Expected FEDAUTH_TOKEN');
        token = message.payload.subarray(8, 8 + message.payload.readUInt32LE(4)).toString('utf16le');
      }
      try { principal = await principalFromToken(token); } catch { return fail(sqlErrors.loginFailed(display), 'token-rejected'); }
    } else if (state.entraOnly) {
      return fail(sqlErrors.entraOnly(login.userName), 'entra-only');
    }
    const database = login.database || 'master';
    if (lower(database) !== 'master' && !store.resources.get(`${state.id}/databases/${lower(database)}`)) return fail(sqlErrors.databaseMissing(database), 'database-missing');
    const engine = await engines.engine(state.name);
    let credentials;
    if (principal) {
      const sid = lower(state.admin?.sid);
      const isAdmin = state.admin && lower(state.admin.tenantId ?? trust.tenantId) === lower(trust.tenantId) && sid && [principal.objectId, principal.appId].includes(sid);
      credentials = isAdmin ? { user: engine.user, password: engine.password } : engines.entraCredentials(engine, principal.objectId);
    } else {
      const adminLogin = state.server.properties?.administratorLogin;
      credentials = adminLogin && login.userName === adminLogin && isSecret(login.password, state.server.properties?.administratorLoginPassword)
        ? { user: engine.user, password: engine.password } : { user: login.userName, password: login.password };
    }
    const session = await openEngineSession({ host: engine.host, port: engine.port,
      login: buildLogin7(login, { userName: credentials.user, password: credentials.password, database }) });
    if (!session.ok) {
      session.socket.destroy();
      return fail(principal || credentials.user === engine.user ? sqlErrors.loginFailed(display) : session.errors[0] ?? sqlErrors.loginFailed(display), 'engine-login-failed');
    }
    const packetSize = negotiatedPacketSize(session.tokens);
    stream.write(packets(packetType.response, login.fedAuth ? withFedAuthAck(session.response.payload) : session.response.payload, packetSize));
    observe({ surface: 'azure-sql', outcome: 'connected', database, principal: principal?.objectId ?? null });
    pipeSession({ client: stream, clientReader: reader, session, state, engines, store, packetSize });
  }

  const server = createServer(raw => {
    sockets.add(raw);
    raw.once('close', () => sockets.delete(raw));
    raw.setNoDelay(true);
    raw.setTimeout(30000, () => raw.destroy());
    raw.on('error', () => {});
    handle(raw).then(() => raw.setTimeout(0)).catch(error => { observe({ surface: 'azure-sql', outcome: 'rejected', reason: error.message }); raw.destroy(); });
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
  backend.on('close', () => client.destroy());
  client.on('close', () => backend.destroy());
  client.on('error', () => backend.destroy());
  (async () => {
    for (;;) {
      const message = await clientReader.read();
      const rpc = message.type === packetType.rpc ? rpcStatement(message.payload) : null;
      const text = message.type === packetType.sqlBatch ? sqlBatchText(message.payload) : rpc?.text;
      const match = text === undefined ? null : externalUser.exec(text);
      if (!match) { for (const packet of message.packets) backend.write(packet.raw); continue; }
      const name = unquote(match[1]);
      const principal = match[2] ? { objectId: lower(match[2]) } : resolveExternalPrincipal(store, name);
      const rewritten = principal
        ? `CREATE USER ${quoteName(name)} FOR LOGIN ${quoteName(await engines.ensureEntraLogin(state.name, principal.objectId))}`
        : `RAISERROR(${quoteText(`Principal '${name}' could not be found or this principal type is not supported.`)}, 16, 1)`;
      backend.write(rpc ? packets(packetType.rpc, rebuildRpcStatement(message.payload, rewritten, rpc.collation), packetSize)
        : packets(packetType.sqlBatch, rebuildSqlBatch(message.payload, rewritten), packetSize));
    }
  })().catch(() => { client.destroy(); backend.destroy(); });
}
