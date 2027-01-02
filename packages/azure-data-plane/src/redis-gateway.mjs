import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { join } from 'node:path';
import { createServer } from 'node:tls';
import { officialEmulatorOptions } from '../../core/src/azure-tier1-capabilities.mjs';
import { requireFreeDisk } from './docker-workloads.mjs';
import { docker, engineArgs, engineConnectionsAllowed, ipv4Number, LocalEngines, removeDockerObject } from './local-engines.mjs';

export const redisImage = officialEmulatorOptions.find(({ id }) => id === 'local-redis').image;
const type = 'microsoft.cache/redis', ruleType = type + '/firewallrules';
const hash = value => createHash('sha256').update(value).digest('hex');
const commands = '+@read +@write +@transaction +@scripting +@pubsub -@dangerous -script|debug +auth +hello +ping +echo +quit +select +client|setinfo +client|setname';

class RedisEngines extends LocalEngines {
  async startContainer(id) {
    await requireFreeDisk(this.directory);
    await this.cleanups.get(id)?.();
    this.shutdown.signal.throwIfAborted();
    const dir = await mkdtemp(join(this.directory, 'r-'));
    const name = 'gs-redis-' + randomBytes(8).toString('hex');
    const password = randomBytes(32).toString('hex');
    const path = join(dir, 'redis.sock');
    const stop = async () => {
      await removeDockerObject(['rm', '-fv', name], 'No such container', 'Redis');
      await rm(dir, { recursive: true, force: true });
      this.cleanups.delete(id);
    };
    this.cleanups.set(id, stop);
    try {
      if (Buffer.byteLength(path) > 107) throw new Error('Redis socket path is too long.');
      await writeFile(join(dir, 'redis.conf'), [
        'port 0', 'unixsocket /run/cache/redis.sock', 'unixsocketperm 700',
        'save ""', 'appendonly no', 'loglevel warning', 'slowlog-log-slower-than -1',
        'maxclients 70', 'maxmemory 128mb', 'proto-max-bulk-len 16mb', 'client-query-buffer-limit 32mb',
        'client-output-buffer-limit normal 16mb 8mb 10',
        // Only this process reaches the socket. The first connection sets the manager and turns this user off.
        'user default on nopass -@all +acl|setuser',
      ].join('\n') + '\n', { mode: 0o600 });
      this.shutdown.signal.throwIfAborted();
      await docker([...engineArgs(name, 'globalstack.engine=redis', '2g'), '--network', 'none', '--read-only',
        '--tmpfs', '/data:size=1m', '--user', `${process.getuid()}:${process.getgid()}`, '--entrypoint', 'redis-server',
        '--mount', `type=bind,source=${dir},target=/run/cache`, redisImage, '/run/cache/redis.conf']);
      let managed = false;
      const configure = async keys => {
        await setUsers(path, managed ? `AUTH manager ${password}` : `ACL SETUSER manager reset on >${password} +acl|setuser`, keys);
        managed = true;
      };
      return { connect: () => connect(path), configure, stop };
    } catch {
      await stop();
      throw new Error('Could not start the Redis backend. Check Docker and the pinned Redis image.');
    }
  }

  probe(engine) {
    return engine.configure(null);
  }
}

function setUsers(path, first, keys) {
  return new Promise((resolve, reject) => {
    const socket = connect(path), expected = '+OK\r\n+OK\r\n';
    let reply = '';
    socket.setTimeout(2000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.once('close', () => reject(new Error('Could not configure the Redis backend.')));
    socket.on('data', chunk => {
      reply += chunk.toString();
      if (reply === expected) resolve();
      if (reply === expected || !expected.startsWith(reply)) socket.destroy();
    });
    socket.write(`${first}\r\nACL SETUSER default reset ${keys
      ? `on #${hash(keys.primaryKey)} #${hash(keys.secondaryKey)} ~* &* ${commands}` : 'off'}\r\n`);
  });
}

export function createRedisGateway({ store, directory, tls, accepting = () => true, start, recordConnection }) {
  const engines = new RedisEngines('Redis', start, 4);
  engines.directory = directory;
  const sessions = new Map();
  const canConnect = () => engineConnectionsAllowed(store, accepting);
  const cacheType = resource => resource.type.toLowerCase() === type;
  function allowed(id, ip) {
    const cache = store.resources.get(id);
    const access = cache?.properties?.publicNetworkAccess ?? undefined;
    if (!cache || access !== undefined && (typeof access !== 'string' || access.toLowerCase() === 'disabled')
      || cache.properties?.disableAccessKeyAuthentication === true) return false;
    const rules = store.resources.ofType?.(ruleType) ?? store.resources.values();
    const source = ipv4Number(ip);
    let hasRules = false;
    for (const rule of rules) {
      if (!rule.id.toLowerCase().startsWith(id + '/firewallrules/') || rule.type.toLowerCase() !== ruleType) continue;
      hasRules = true;
      const low = ipv4Number(rule.properties?.startIP), high = ipv4Number(rule.properties?.endIP);
      if (source !== null && low !== null && high !== null && low <= source && source <= high) return true;
    }
    return !hasRules;
  }

  async function attach(socket) {
    try {
      const record = recordConnection?.(socket, 'redis', 'redis');
      if (record === null) return socket.destroy();
      if (!canConnect()) return socket.destroy();
      const host = String(socket.servername || '').toLowerCase();
      const caches = store.resources.ofType?.(type) ?? store.resources.values();
      const matches = [...caches].filter(cache => cacheType(cache)
        && [`${cache.name.toLowerCase()}.redis.localhost`, `${cache.name.toLowerCase()}.redis.cache.windows.net`].includes(host));
      const id = matches.length === 1 && matches[0].id.toLowerCase();
      if (id) record?.(id);
      if (!id || !allowed(id, socket.remoteAddress)) return socket.destroy();
      const keys = store.listServiceKeys(matches[0]);
      const current = () => !socket.destroyed && canConnect() && allowed(id, socket.remoteAddress)
        && store.listServiceKeys(store.resources.get(id)) === keys;
      sessions.set(socket, { id, current });
      socket.on('error', () => socket.destroy());
      socket.once('close', () => sessions.delete(socket));
      socket.setTimeout?.(150000, () => socket.destroy());
      await engines.operations.get(id);
      if (!current()) return socket.destroy();
      const engine = await engines.engine(id, canConnect);
      if (!current()) return socket.destroy();
      if (engine.keys !== keys) {
        engine.keys = keys;
        engine.configured = Promise.resolve(engine.configured).catch(() => {}).then(() => engine.configure(keys));
        const pending = engine.configured;
        pending.catch(() => { if (engine.configured === pending) engine.keys = null; });
      }
      await engine.configured;
      if (!current()) return socket.destroy();
      const backend = engine.connect();
      backend.on('error', () => socket.destroy());
      backend.once('close', () => socket.destroy());
      socket.once('close', () => backend.destroy());
      socket.setTimeout?.(0);
      socket.pipe(backend).pipe(socket);
      if (record) {
        if (backend.connecting) backend.once('connect', () => record(null, null, true));
        else record(null, null, true);
      }
    } catch { socket.destroy(); }
  }

  const server = tls && createServer({ ...tls, minVersion: 'TLSv1.2', handshakeTimeout: 30000 }, attach);
  const close = () => { for (const socket of sessions.keys()) socket.destroy(); };
  if (server) {
    server.maxConnections = 64;
    server.closeAllConnections = close;
  }
  return { server, attach,
    refresh() {
      for (const [socket, { current }] of sessions) {
        try { if (!current()) socket.destroy(); }
        catch { socket.destroy(); }
      }
    },
    remove(id) {
      id = id.toLowerCase();
      for (const [socket, session] of sessions) if (session.id === id) socket.destroy();
      return engines.enqueue(id, () => engines.stop(id));
    },
    dispose() { close(); return engines.dispose(); },
  };
}
