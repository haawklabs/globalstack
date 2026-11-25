import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import test from 'node:test';
import { documentServer } from './ingress.mjs';
import { AccessError } from './auth.mjs';
import { httpExchange } from '../http-exchange.mjs';

const bytes = Buffer.alloc(10 * 1024 ** 2 + 1, 65);
const headers = { 'content-type': 'text/plain', 'x-document-name': 'report.txt',
  'idempotency-key': '88888888-8888-4888-8888-888888888888' };
async function fixture(t, timeoutMs = 5000, verify = async () => ({ tenant: 'synthetic', subject: 'synthetic' })) {
  let backendCalls = 0;
  const events = [], upstreamErrors = [], servers = [];
  const listen = async server => {
    servers.push(server);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${server.address().port}`;
  };
  t.after(async () => {
    for (const server of servers.reverse()) {
      server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    }
  });
  // Authentication itself is covered separately. This fixture isolates transport.
  const applicationServer = documentServer({ verify,
    rejectionDrainTimeoutMs: timeoutMs, log: event => events.push(event),
    getClients: async () => { backendCalls++; throw new Error('Rejected input reached a backend'); } });
  const application = await listen(applicationServer);
  const proxy = await listen(createServer((incoming, outgoing) => {
    const upstream = request(`${application}${incoming.url}`, { method: incoming.method, headers: incoming.headers }, response => {
      outgoing.writeHead(response.statusCode, response.headers); response.pipe(outgoing);
    });
    upstream.on('error', error => {
      upstreamErrors.push(error.code);
      if (!outgoing.headersSent) outgoing.writeHead(502);
      outgoing.end();
    });
    incoming.on('error', () => upstream.destroy());
    outgoing.once('close', () => upstream.destroy());
    incoming.pipe(upstream);
  }));
  return { application, applicationServer, proxy, events, upstreamErrors, backendCalls: () => backendCalls };
}

test('modest oversized uploads preserve 413 through a streaming proxy without backend access', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 3; i++) {
    const response = await httpExchange(`${f.proxy}/documents`, { method: 'POST', headers, body: bytes });
    assert.equal(response.status, 413);
    assert.equal(response.body.error, 'file_size_out_of_range');
  }
  assert.deepEqual(f.upstreamErrors, []); assert.equal(f.backendCalls(), 0);
});

test('a paced oversized upload completes before its proxy receives 413', async t => {
  const f = await fixture(t);
  let sent = 0;
  const response = await new Promise((resolve, reject) => {
    const req = request(`${f.proxy}/documents`, { method: 'POST', headers: { ...headers, 'content-length': bytes.length } }, res => {
      res.resume(); res.once('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    const timer = setInterval(() => {
      if (req.destroyed) { clearInterval(timer); return; }
      const end = Math.min(sent + 64 * 1024, bytes.length);
      req.write(bytes.subarray(sent, end)); sent = end;
      if (sent === bytes.length) { clearInterval(timer); req.end(); }
    }, 1);
    req.once('close', () => clearInterval(timer));
  });
  assert.equal(response, 413); assert.equal(sent, bytes.length);
  assert.equal(f.backendCalls(), 0); assert.deepEqual(f.upstreamErrors, []);
});

test('slow rejected bodies release admission slots within the absolute deadline', async t => {
  const f = await fixture(t, 30), started = Date.now();
  for (let i = 0; i < 8; i++) {
    const result = await new Promise(resolve => {
      const req = request(`${f.application}/documents`, { method: 'POST', headers: { ...headers, 'content-length': bytes.length } }, res => {
        res.resume(); res.once('end', () => resolve({ status: res.statusCode }));
      });
      req.setTimeout(1000, () => req.destroy());
      req.on('error', error => resolve({ error: error.code })); req.write('a');
    });
    assert.ok(result.error || result.status === 408);
  }
  assert.ok(Date.now() - started < 2000);
  assert.equal(f.events.filter(event => event.status === 408).length, 8);
  const next = await httpExchange(`${f.application}/documents`, { method: 'POST',
    headers: { ...headers, 'content-type': 'application/octet-stream' }, body: Buffer.from('unsupported') });
  assert.equal(next.status, 415); assert.equal(f.backendCalls(), 0);
});

test('declarations above the discard ceiling are rejected without waiting for their body', async t => {
  const f = await fixture(t), started = Date.now();
  const status = await new Promise((resolve, reject) => {
    const req = request(`${f.application}/documents`, { method: 'POST',
      headers: { ...headers, 'content-length': 11 * 1024 ** 2 + 1 } }, res => {
      res.resume(); res.once('end', () => resolve(res.statusCode));
    });
    req.setTimeout(1000, () => req.destroy()); req.on('error', reject); req.flushHeaders();
  });
  assert.equal(status, 413); assert.ok(Date.now() - started < 1000); assert.equal(f.backendCalls(), 0);
});


test('peer disconnects release discarded-body admission slots', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 8; i++) {
    const arrived = new Promise(resolve => f.applicationServer.once('request', resolve));
    const req = request(`${f.application}/documents`, { method: 'POST', headers: { ...headers, 'content-length': bytes.length } });
    req.on('error', () => {}); req.write('a');
    await arrived; await new Promise(setImmediate);
    req.destroy();
    const deadline = Date.now() + 1000;
    while (f.events.length < i + 1 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(f.events.length, i + 1);
  }
  assert.ok(f.events.every(event => event.code === 'incomplete_document'));
  const next = await httpExchange(`${f.application}/documents`, { method: 'POST',
    headers: { ...headers, 'content-type': 'application/octet-stream' }, body: Buffer.from('unsupported') });
  assert.equal(next.status, 415); assert.equal(f.backendCalls(), 0);
});

test('unauthenticated oversized declarations are rejected without draining their bodies', async t => {
  const f = await fixture(t, 5000, async () => { throw new AccessError(401, 'invalid_token'); });
  const started = Date.now();
  const status = await new Promise((resolve, reject) => {
    const req = request(`${f.application}/documents`, { method: 'POST', headers: { ...headers, 'content-length': bytes.length } }, res => {
      res.resume(); res.once('end', () => resolve(res.statusCode));
    });
    req.setTimeout(1000, () => req.destroy()); req.on('error', reject); req.flushHeaders();
  });
  assert.equal(status, 401); assert.ok(Date.now() - started < 1000); assert.equal(f.backendCalls(), 0);
});


for (const ending of ['timeout', 'disconnect']) {
  test(`eight simultaneous rejected uploads restore capacity after ${ending}`, async t => {
    const f = await fixture(t, 1000), clients = [], completions = [];
    let seen = 0;
    const arrived = new Promise(resolve => f.applicationServer.on('request', () => { if (++seen === 8) resolve(); }));
    for (let i = 0; i < 8; i++) {
      const req = request(`${f.application}/documents`, { method: 'POST', headers: { ...headers, 'content-length': bytes.length } });
      completions.push(new Promise(resolve => req.on('error', resolve)));
      req.setTimeout(2000, () => req.destroy()); req.write('a'); clients.push(req);
    }
    await arrived; await new Promise(setImmediate);
    const busy = await httpExchange(`${f.application}/documents`, { method: 'POST',
      headers: { ...headers, 'content-type': 'application/octet-stream' }, body: Buffer.from('unsupported') });
    assert.equal(busy.status, 503);
    if (ending === 'disconnect') for (const req of clients) req.destroy();
    await Promise.all(completions);
    const deadline = Date.now() + 1000;
    while (f.events.length < 8 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(f.events.filter(event => event.code === (ending === 'timeout' ? 'request_body_timeout' : 'incomplete_document')).length, 8);
    const next = await httpExchange(`${f.application}/documents`, { method: 'POST',
      headers: { ...headers, 'content-type': 'application/octet-stream' }, body: Buffer.from('unsupported') });
    assert.equal(next.status, 415); assert.equal(f.backendCalls(), 0);
  });
}

test('a disconnect during authentication does not wait for a later drain timeout', { timeout: 2000 }, async t => {
  let release;
  const verified = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, 5000, async () => { await verified; return { tenant: 'synthetic', subject: 'synthetic' }; });
  const arrived = new Promise(resolve => f.applicationServer.once('request', resolve));
  const req = request(`${f.application}/documents`, { method: 'POST', headers: { ...headers, 'content-length': bytes.length } });
  req.on('error', () => {}); req.write('a');
  const incoming = await arrived;
  const aborted = new Promise(resolve => incoming.once('aborted', resolve));
  req.destroy(); await aborted; release();
  const deadline = Date.now() + 500;
  while (f.events.length === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(f.events.length, 1); assert.equal(f.events[0].code, 'incomplete_document');
  assert.equal(f.backendCalls(), 0);
});
