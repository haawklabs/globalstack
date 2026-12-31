import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const guards = fileURLToPath(new URL('../../integrations/inference/no-egress/', import.meta.url));
// `.invalid` never resolves, so nothing leaves the machine even without the guard.
const node = {
  get: url => `require('node:http').get('${url}', res => res.resume()).on('error', error => console.log(error.message))`,
  tls: url => `require('node:https').get('${url.replace('http:', 'https:')}').on('error', error => console.log(error.message))`,
  'socket with an empty path': () => "require('node:net').connect({ host: 'example.invalid', port: 80, path: '' }).on('error', error => console.log(error.message))",
  'socket with a port as text': () => "require('node:net').connect('443 ', 'example.invalid').on('error', error => console.log(error.message))",
  fetch: url => `fetch('${url}').then(res => res.text(), error => console.log(error.cause.message))`,
};
const python = {
  urllib: url => `import urllib.request\ntry:\n  urllib.request.urlopen('${url}').read()\nexcept OSError as error:\n  print(error)`,
  socket: () => "import socket\ntry:\n  socket.socket().connect(('192.0.2.1', 80))\nexcept OSError as error:\n  print(error)",
};

async function run(t, command, args, env) {
  const dir = await mkdtemp(join(tmpdir(), 'inference-guard-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = join(dir, 'egress.log');
  const { stdout } = await promisify(execFile)(command, args, { timeout: 20000, env: { PATH: process.env.PATH, EGRESS_LOG: log, ...env } });
  return { stdout, log: (await readFile(log, 'utf8')).trim().split('\n') };
}
const runNode = (t, code) => run(t, process.execPath, ['--require', join(guards, 'guard.cjs'), '-e', code], {});
const runPython = (t, code) => run(t, 'python3', ['-c', code], { PYTHONPATH: guards, PYTHONDONTWRITEBYTECODE: '1' });

for (const [start, clients] of [[runNode, node], [runPython, python]]) {
  for (const [name, code] of Object.entries(clients)) {
    test(`the network guard blocks and records ${name}`, async t => {
      const { stdout, log } = await start(t, code('http://example.invalid/'));
      assert.match(stdout, /is blocked in this check|ECONNREFUSED 127\.0\.0\.1:9/);
      assert.equal(log[0], 'loaded');
      assert.match(log[1], /^blocked (example\.invalid|192\.0\.2\.1)/);
    });
  }
}

test('the network guard lets loopback through', async t => {
  let answered = 0;
  const server = http.createServer((req, res) => { answered += 1; res.end('ok'); }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/`;
  for (const result of [await runNode(t, node.get(url)), await runNode(t, node.fetch(url)), await runPython(t, python.urllib(url))]) assert.deepEqual(result, { stdout: '', log: ['loaded'] });
  assert.equal(answered, 3);
});
