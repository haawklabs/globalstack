import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';

function socket() {
  return Object.assign(new EventEmitter(), { destroyed: false, destroy() { this.destroyed = true; } });
}

for (const [probe, silent] of [
  ['proxy', 'proxy health retrieval'], ['proxy', ''],
  ['https', 'TLS negotiation'], ['https', 'management response'], ['https', ''],
]) {
  test(silent || `${probe} succeeds`, async ({ mock }) => {
    const raw = socket(), secure = socket();
    const original = globalThis.setTimeout;
    mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => original(fn, Math.min(ms, 20), ...args));
    mock.method(tls, 'connect', () => {
      if (silent !== 'TLS negotiation') queueMicrotask(() => secure.emit('secureConnect'));
      return secure;
    });
    mock.method(http, 'request', (options, response) => {
      const req = new EventEmitter();
      options.signal?.addEventListener('abort', () => req.emit('error', options.signal.reason));
      req.end = () => queueMicrotask(() => {
        if (options.method === 'CONNECT') req.emit('connect', { statusCode: probe === 'proxy' ? 403 : 200 }, raw);
        else if (silent !== 'management response') response({ statusCode: 200 });
      });
      return req;
    });
    let healthSignal;
    mock.method(globalThis, 'fetch', async (_, { signal } = {}) => {
      healthSignal = signal;
      return { json: () => silent ? new Promise((_, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason));
      }) : { tls: { proxy: { passThrough: false } } } };
    });
    mock.method(console, 'log', () => {});
    const stderr = mock.method(console, 'error', () => {});
    mock.method(process, 'exit', code => { throw Error(`exit ${code}`); });
    const argv = process.argv, env = process.env;
    process.argv = [...argv.slice(0, 2), probe];
    process.env = { ...env, HTTPS_PROXY: 'http://globalstack:4770', SSL_CERT_FILE: fileURLToPath(new URL('./probe.mjs', import.meta.url)) };
    syncBuiltinESMExports();
    let guard;
    try {
      const run = Promise.race([
        import(`./probe.mjs?${probe}=${silent}`),
        new Promise((_, reject) => { guard = original(() => reject(Error('The probe remained pending')), 250); }),
      ]);
      if (silent) {
        await assert.rejects(run, /^Error: exit 1$/);
        assert.match(stderr.mock.calls[0].arguments[0], new RegExp(silent));
      } else {
        await run;
      }
      assert.ok((probe === 'proxy' ? raw : secure).destroyed);
      if (silent === 'proxy health retrieval') assert.ok(healthSignal.aborted);
    } finally {
      clearTimeout(guard);
      process.argv = argv;
      process.env = env;
      mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
}
