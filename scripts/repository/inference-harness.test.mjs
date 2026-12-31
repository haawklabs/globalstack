import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { assertScripted, startRecorder } from '../../integrations/inference/harness.mjs';

const body = JSON.stringify({ messages: [{ role: 'user', content: 'question' }] });

// A recorder in front of a server that gives these answers in order.
async function setup(t, answers) {
  const upstream = http.createServer((req, res) => {
    req.resume().on('end', () => {
      const { status, drop, endless } = answers.shift();
      if (drop) return req.socket.destroy();
      res.writeHead(status, { 'x-globalstack-backend': 'script' }).write('x');
      return endless || res.end();
    });
  }).listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const requests = [], recorder = await startRecorder(new URL(`http://127.0.0.1:${upstream.address().port}`), requests);
  t.after(() => { for (const server of [upstream, recorder]) { server.close(); server.closeAllConnections(); } });
  const url = `http://127.0.0.1:${recorder.address().port}/openai/deployments/chat/chat/completions`;
  const ask = async () => { const response = await fetch(url, { method: 'POST', body }); await response.text(); return response.status; };
  // Leaves as soon as the answer starts.
  const leave = () => new Promise(done => {
    const req = http.request(url, { method: 'POST' }, res => { res.destroy(); done(); });
    req.on('error', () => {}).end(body);
  });
  return { ask, leave, check: statuses => assertScripted({ requests, output: '' }, [['chat', 'question', statuses]]) };
}

test('a request that is sent again after its 429 is a retry', async t => {
  const { ask, check } = await setup(t, [{ status: 429 }, { status: 200 }]);
  assert.deepEqual([await ask(), await ask()], [429, 200]);
  check([429, 200]);
});

test('two requests at the same time are not a retry', async t => {
  const { ask, check } = await setup(t, [{ status: 429 }, { status: 200 }]);
  await Promise.all([ask(), ask()]);
  assert.throws(() => check([429, 200]));
});

test('a request that the server drops is not forgotten', async t => {
  const { ask, check } = await setup(t, [{ drop: true }, { status: 200 }]);
  await assert.rejects(ask());
  assert.equal(await ask(), 200);
  assert.throws(() => check([200]), /got no complete answer/);
});

test('an answer that the tool did not wait for does not count', async t => {
  const { ask, leave, check } = await setup(t, [{ status: 429, endless: true }, { status: 200 }]);
  await leave();
  assert.equal(await ask(), 200);
  assert.throws(() => check([429, 200]), /got no complete answer/);
});

test('a question in text parts is the same question', () => {
  const parts = JSON.stringify({ messages: [{ role: 'user', content: [{ type: 'text', text: 'ques' }, { type: 'text', text: 'tion' }] }] });
  assertScripted({ requests: [{ path: '/deployments/chat/', body: parts, status: 200, backend: 'script', complete: true }], output: '' }, [['chat', 'question', [200]]]);
});

test('a retry with other instructions or settings is not the same request', () => {
  const request = more => ({ path: '/deployments/chat/', status: 200, backend: 'script', complete: true, before: 1, turn: 2, body: JSON.stringify({ messages: [{ role: 'user', content: 'question' }], ...more }) });
  const check = second => assertScripted({ requests: [{ ...request({}), status: 429, before: 0, turn: 1 }, second], output: '' }, [['chat', 'question', [429, 200]]]);
  check(request({}));
  assert.throws(() => check(request({ temperature: 1 })), /repeated with other content/);
  assert.throws(() => check(request({ messages: [{ role: 'system', content: 'Answer in French.' }, { role: 'user', content: 'question' }] })), /more than its question/);
});
