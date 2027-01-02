import { execFile } from 'node:child_process';
import { isIP } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { workloadOwnerArgs } from './workload-owner.mjs';

const runDocker = promisify(execFile);
const lower = value => String(value ?? '').toLowerCase();
export const docker = async (args, env) => (await runDocker('docker', args, { env, timeout: 30000, maxBuffer: 16384 })).stdout.trim();
export const engineArgs = (name, label, memory) => ['run', '-d', '--rm', '--pull', 'never', '--name', name, '--label', label,
  ...workloadOwnerArgs(), '--memory', memory, '--pids-limit', '512', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges'];

export async function removeDockerObject(args, missing, service) {
  try { await docker(args); }
  catch (error) {
    if (!String(error.stderr ?? '').includes(missing)) throw new Error(`Could not remove the ${service} backend.`);
  }
}

export function ipv4Number(value) {
  const address = String(value ?? '').replace(/^::ffff:/i, '');
  if (isIP(address) !== 4) return null;
  return address.split('.').reduce((number, octet) => number * 256 + Number(octet), 0);
}

export function engineConnectionsAllowed(store, accepting) {
  return !store.stateReplacements && accepting();
}

export class LocalEngines {
  constructor(service, start, startLimit = Infinity) {
    this.service = service;
    this.startLimit = startLimit;
    this.starting = 0;
    this.engines = new Map();
    this.operations = new Map();
    this.retiring = new Map();
    this.cleanups = new Map();
    this.shutdown = new AbortController();
    this.startEngine = start ?? (id => this.startContainer(id));
  }

  engine(serverId, accepting) {
    const key = lower(serverId);
    const { signal } = this.shutdown;
    if (signal.aborted) return Promise.reject(signal.reason);
    if (accepting && !accepting()) return Promise.reject(new Error(`The ${this.service} backend is not accepting connections.`));
    if (this.retiring.has(key)) {
      const pending = this.stop(key), retirement = this.retiring.get(key);
      return pending.then(() => {
        if (retirement.deletionRequested) throw new Error(`The ${this.service} server was deleted.`);
        return this.engine(key, accepting);
      });
    }
    if (!this.engines.has(key)) {
      if (this.starting >= this.startLimit) return Promise.reject(new Error(`Too many ${this.service} backends are starting.`));
      this.starting++;
      const ready = (async () => {
        const engine = await this.startEngine(key);
        const deadline = Date.now() + 90000;
        try {
          for (;;) {
            signal.throwIfAborted();
            try { await this.probe(engine); break; }
            catch (error) { if (Date.now() >= deadline) throw error; }
            await delay(1000, undefined, { signal });
          }
          signal.throwIfAborted();
          return engine;
        } catch (error) {
          await engine.stop?.();
          throw signal.aborted ? signal.reason : error;
        }
      })().finally(() => { this.starting--; });
      ready.catch(() => this.engines.delete(key));
      this.engines.set(key, ready);
    }
    return this.engines.get(key);
  }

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
      this.retired?.(key);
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
    this.shutdown.abort(new Error(`The ${this.service} backend is stopping.`));
    await Promise.allSettled(this.operations.values());
    const ids = new Set([...this.engines.keys(), ...this.cleanups.keys()]);
    const stopped = await Promise.allSettled([...ids].map(id => this.stop(id).catch(() => this.stop(id))));
    if (stopped.some(result => result.status === 'rejected')) throw new Error(`${this.service} backend cleanup is incomplete.`);
  }
}
