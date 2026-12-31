import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { rmSync } from 'node:fs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(process.env.GLOBALSTACK_CHECK_ROOT || join(here, '../..'));
const subdomain = 'evalsuite';
const deployments = [
  { name: 'support-chat', model: 'gpt-4.1-mini', version: '2025-04-14' },
  { name: 'judge', model: 'gpt-4.1-mini', version: '2025-04-14' },
  { name: 'embeddings', model: 'text-embedding-3-small', version: '1' },
];

const children = new Set(), homes = new Set();
// Each child leads its own process group, so that processes it started stop with it.
const signal = (child, name) => { try { process.kill(-child.pid, name); } catch (error) { if (error.code !== 'ESRCH') throw error; } };
process.on('exit', () => {
  for (const child of children) signal(child, 'SIGKILL');
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});
for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(name, () => process.exit(1));

function launch(command, args, options) {
  const child = spawn(command, args, { ...options, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const started = { child, output: '' };
  if (child.pid) children.add(child);
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', text => { started.output += text; });
  started.closed = new Promise(done => {
    child.once('error', error => done({ error }));
    // Whatever the process left running in its group stops with it.
    child.once('exit', () => signal(child, 'SIGKILL'));
    child.once('close', (status, killedBy) => { children.delete(child); done({ status, killedBy }); });
  });
  return started;
}

async function stop({ child, closed }) {
  if (!children.has(child)) return;
  signal(child, 'SIGTERM');
  const timer = setTimeout(() => signal(child, 'SIGKILL'), 5000);
  await closed;
  clearTimeout(timer);
}

async function startEmulator(script, home) {
  // The environment is built from nothing, so no model server, recording or proxy of the caller can answer.
  const emulator = launch(process.execPath, [join(root, 'bin/globalstack.mjs'), 'start', '--random-ports'], {
    cwd: home, env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, GLOBALSTACK_IOTHUB_MQTT_PORT: 'off', GLOBALSTACK_OPENAI_SCRIPT: script },
  });
  try {
    const deadline = Date.now() + 30000;
    while (!emulator.output.includes('State is in memory')) {
      assert.ok(children.has(emulator.child) && Date.now() < deadline, 'it did not get ready');
      await new Promise(done => setTimeout(done, 50));
    }
    const url = name => new URL(new RegExp(`(http://\\S+)\\s+${name}\\b`).exec(emulator.output)?.[1]);
    return { ...emulator, management: url('GLOBALSTACK_ARM_PORT').origin, cognitive: url('GLOBALSTACK_COGNITIVE_PORT') };
  } catch (error) {
    await stop(emulator);
    throw new Error(`The emulator did not start: ${error.message}\n${emulator.output}`);
  }
}

async function createAccount(management) {
  const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/evaluation';
  const account = `${group}/providers/Microsoft.CognitiveServices/accounts/${subdomain}`;
  const call = async (method, path, version, body) => {
    const response = await fetch(`${management}${path}?api-version=${version}`, { method, body: body && JSON.stringify(body),
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' } });
    const text = await response.text();
    assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
    return JSON.parse(text);
  };
  await call('PUT', group, '2024-03-01', { location: 'swedencentral' });
  await call('PUT', account, '2024-10-01', { location: 'swedencentral', kind: 'OpenAI', sku: { name: 'S0' }, properties: { customSubDomainName: subdomain } });
  for (const { name, model, version } of deployments) {
    await call('PUT', `${account}/deployments/${name}`, '2024-10-01',
      { sku: { name: 'Standard', capacity: 100 }, properties: { model: { format: 'OpenAI', name: model, version } } });
  }
  return (await call('POST', `${account}/listKeys`, '2024-10-01')).key1;
}

// Passes every request on unchanged, Host header included, and notes who answered it. A request counts from its arrival,
// and is complete when the whole answer went out to the tool.
export async function startRecorder(target, requests) {
  let answers = 0;
  const server = http.createServer((req, res) => {
    const chunks = [], request = { path: req.url.split('?')[0], body: '', before: answers, complete: false };
    requests.push(request);
    res.on('finish', () => Object.assign(request, { complete: true, turn: answers += 1 }));
    req.on('data', chunk => chunks.push(chunk)).on('end', () => {
      request.body = Buffer.concat(chunks).toString();
      const upstream = http.request({ host: target.hostname, port: target.port, method: req.method, path: req.url, headers: req.headers }, answer => {
        Object.assign(request, { status: answer.statusCode, backend: answer.headers['x-globalstack-backend'] });
        res.writeHead(answer.statusCode, answer.headers);
        answer.on('error', error => res.destroy(error)).pipe(res);
      });
      upstream.on('error', error => res.destroy(error));
      upstream.end(Buffer.concat(chunks));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

async function assertNoModel(endpoint, key) {
  const response = await fetch(`${endpoint}/openai/deployments/support-chat/chat/completions?api-version=2024-10-21`, { method: 'POST',
    headers: { 'api-key': key, 'content-type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'No rule matches this.' }] }) });
  const text = await response.text();
  assert.equal(response.status, 404, text);
  assert.equal(JSON.parse(text).error.code, 'GlobalStackCassetteMiss');
}

/** Starts the emulator with a script and passes `body` a function that runs the tool and returns what it did. */
export async function withEmulator(script, body) {
  const home = await mkdtemp(join(tmpdir(), 'inference-check-'));
  homes.add(home);
  let emulator, recorder;
  try {
    emulator = await startEmulator(script, home);
    const key = await createAccount(emulator.management);
    const requests = [];
    recorder = await startRecorder(emulator.cognitive, requests);
    // The only account answers at the numeric address, so no name has to resolve.
    const endpoint = `http://127.0.0.1:${recorder.address().port}`;
    await assertNoModel(endpoint, key);

    const egress = join(home, 'egress.log'), closed = 'http://127.0.0.1:9', direct = 'localhost,.localhost,127.0.0.1';
    const run = async (command, args, env = {}) => {
      requests.length = 0;
      await writeFile(egress, '');
      const tool = launch(command, args, { cwd: home, env: { PATH: process.env.PATH, HOME: home, TMPDIR: home,
        HTTP_PROXY: closed, HTTPS_PROXY: closed, NO_PROXY: direct, http_proxy: closed, https_proxy: closed, no_proxy: direct,
        EGRESS_LOG: egress, NODE_OPTIONS: `--require "${join(here, 'no-egress/guard.cjs')}"`, PYTHONPATH: join(here, 'no-egress'), PYTHONDONTWRITEBYTECODE: '1', ...env } });
      const timer = setTimeout(() => signal(tool.child, 'SIGKILL'), 120000);
      const { status, killedBy, error } = await tool.closed;
      clearTimeout(timer);
      if (error) throw new Error(`${command} cannot be started (${error.code}). Install the tool first, see docs/evaluation/inference-evaluation.md.`);
      assert.equal(killedBy, null, `${command} was stopped by ${killedBy}:\n${tool.output}`);
      const guard = (await readFile(egress, 'utf8')).split('\n').filter(Boolean);
      assert.ok(guard.includes('loaded'), 'The network guard was not loaded into the tool');
      assert.deepEqual(guard.filter(line => line !== 'loaded'), [], 'The tool tried to connect to another host without the proxy');
      return { status, output: tool.output, requests: [...requests] };
    };
    await body({ run, home, endpoint, key });
    assert.ok(children.has(emulator.child), `The emulator stopped by itself:\n${emulator.output}`);
    await stop(emulator);
    assert.deepEqual(await emulator.closed, { status: 0, killedBy: null }, `The emulator did not stop cleanly:\n${emulator.output}`);
  } finally {
    recorder?.close();
    recorder?.closeAllConnections();
    if (emulator) await stop(emulator);
  }
}

// What a request asks: its only question, or the text to embed. Every case of the suites is a conversation of one message.
// Only the judge gets instructions as well.
function asked({ path, body }) {
  const { messages, input } = JSON.parse(body);
  if (!messages) return [input].flat().join('\n');
  const conversation = messages.filter(({ role }) => role !== 'system' || !path.includes('/judge/'));
  assert.deepEqual(conversation.map(({ role }) => role), ['user'], `A request carries more than its question:\n${body}`);
  const { content } = conversation[0];
  return Array.isArray(content) ? content.map(({ text }) => text).join('') : content;
}

/**
 * The tool sent exactly the expected requests, given as [deployment, text, statuses in order], and the script answered them all.
 * The text is the whole question, or a function that recognises it.
 */
export function assertScripted({ requests, output }, expected) {
  const seen = expected.map(([deployment, text]) => [deployment, text, []]);
  const refused = new Map(), sent = new Map();
  for (const { path, body, status, backend, before, turn, complete } of requests) {
    assert.ok(complete, `A request to ${path} got no complete answer`);
    assert.equal(backend, 'script', `${path} answered ${status} without the script`);
    const said = asked({ path, body });
    const matches = seen.filter(([deployment, text]) => path.includes(`/deployments/${deployment}/`) && (typeof text === 'function' ? text(said) : text === said));
    assert.equal(matches.length, 1, `A request to ${path} fits ${matches.length} of the expected ones:\n${said}`);
    assert.deepEqual(JSON.parse(body), sent.get(matches[0]) ?? JSON.parse(body), `A request to ${path} was repeated with other content`);
    sent.set(matches[0], JSON.parse(body));
    if (refused.has(matches[0])) assert.ok(before >= refused.get(matches[0]), `A request to ${path} was sent twice and not again after the 429`);
    if (status === 429) refused.set(matches[0], turn);
    matches[0][2].push(status);
  }
  assert.deepEqual(seen, expected, output);
}

/** Runs a check and reports its time. A failure of any step ends with exit code 1. */
export async function main(name, check) {
  const started = performance.now();
  try {
    await check();
    console.log(`${name}: passed in ${((performance.now() - started) / 1000).toFixed(1)} s`);
  } catch (error) {
    console.error(`${name}: failed\n${error.stack}`);
    process.exitCode = 1;
  }
}

