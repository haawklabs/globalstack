import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { createHostAllowlist, createOriginAllowlist, createTargetAllowlist } from '../../src/http/host-allowlist.mjs';
import { listen } from '../../src/server/server.mjs';
import { CloudTasksStore } from '../../src/services/cloud-tasks/store.mjs';

function send(runtime, path, host, { method = 'GET', body, headers = {} } = {}) {
  const { port } = runtime.server.address();
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path, method, headers: { host, 'content-type': 'application/json', ...headers } }, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body: text ? JSON.parse(text) : null }));
    });
    request.on('error', reject);
    request.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

test('GCP host allowlist accepts loopback, addresses, googleapis.com and configured hosts', () => {
  const allowed = createHostAllowlist({ env: { GLOBALSTACK_ALLOWED_HOSTS: 'emulator,*.dev.test' } });
  for (const host of ['localhost:8765', 'api.localhost', '127.0.0.1:8765', '[::1]:8765', 'storage.googleapis.com',
    'bucket.storage.googleapis.com', 'pubsub.googleapis.com:443', 'emulator', 'a.dev.test', undefined]) {
    assert.equal(allowed(host), true, String(host));
  }
  for (const host of ['attacker.example', 'googleapis.com.attacker.example', 'evilgoogleapis.com', 'localhost.attacker.example', '']) {
    assert.equal(allowed(host), false, host);
  }
});

test('GCP listener rejects rebound hosts before routing', async () => {
  const runtime = await listen({ port: 0 });
  try {
    const rejected = await send(runtime, '/storage/v1/b?project=globalstack-local', 'attacker.example', {
      method: 'POST', body: { name: 'rebound-bucket' },
    });
    assert.equal(rejected.status, 403);
    assert.equal(rejected.body.error.status, 'PERMISSION_DENIED');
    assert.match(rejected.body.error.message, /GLOBALSTACK_ALLOWED_HOSTS/);
    const listed = await send(runtime, '/storage/v1/b?project=globalstack-local', 'storage.googleapis.com');
    assert.notEqual(listed.status, 403);
    assert.ok(!JSON.stringify(listed.body).includes('rebound-bucket'));
  } finally {
    await runtime.close();
  }
});

test('Cloud Tasks only targets loopback and configured hosts', async () => {
  const isAllowedTarget = createTargetAllowlist({ env: { GLOBALSTACK_ALLOWED_HOSTS: 'worker.internal,10.0.0.7' } });
  for (const url of ['http://localhost:8080/run', 'http://api.localhost/', 'http://127.0.0.1:9000/', 'http://127.1.2.3/', 'https://[::1]/x',
    'http://[::ffff:127.0.0.1]:9000/', 'https://worker.internal/task', 'http://10.0.0.7/']) {
    assert.equal(isAllowedTarget(url), true, url);
  }
  for (const url of ['https://attacker.example/', 'https://pubsub.googleapis.com/', 'file:///etc/passwd', 'ftp://127.0.0.1/', 'not a url',
    'http://169.254.169.254/computeMetadata/v1/', 'http://[fe80::1]/', 'http://[::ffff:169.254.169.254]/', 'http://[::ffff:8.8.8.8]/',
    'http://8.8.8.8/', 'http://10.0.0.5/', 'http://0.0.0.0:9000/']) {
    assert.equal(isAllowedTarget(url), false, url);
  }

  const store = new CloudTasksStore({ isAllowedTarget });
  store.createQueue({ projectId: 'p', location: 'l', queueId: 'q' });
  assert.deepEqual(store.createTask({ projectId: 'p', location: 'l', queueId: 'q', task: { name: 't1', httpRequest: { url: 'https://attacker.example/' } } }),
    { disallowedTarget: true });

  const runtime = await listen({ port: 0 });
  try {
    await send(runtime, '/v2/projects/p/locations/l/queues?queueId=q', 'localhost', { method: 'POST', body: {} });
    const created = await send(runtime, '/v2/projects/p/locations/l/queues/q/tasks', 'localhost', {
      method: 'POST', body: { task: { name: 'projects/p/locations/l/queues/q/tasks/t1', httpRequest: { url: 'https://attacker.example/hook' } } },
    });
    assert.equal(created.status, 400);
    assert.equal(created.body.error.status, 'INVALID_ARGUMENT');
    assert.match(created.body.error.message, /GLOBALSTACK_ALLOWED_HOSTS/);
  } finally {
    await runtime.close();
  }
});

test('Cloud Tasks targets in GLOBALSTACK_ALLOWED_HOSTS may include link-local addresses only when listed', () => {
  assert.equal(createTargetAllowlist({ env: {} })('http://169.254.169.254/'), false);
  assert.equal(createTargetAllowlist({ env: { GLOBALSTACK_ALLOWED_HOSTS: '169.254.169.254' } })('http://169.254.169.254/'), true);
});

test('Cloud Tasks records a redirect instead of following it', async () => {
  let forwarded = 0;
  const target = http.createServer((request, response) => { forwarded++; response.end('ok'); });
  await new Promise(resolve => target.listen(0, '127.0.0.1', resolve));
  const redirector = http.createServer((request, response) => {
    response.writeHead(302, { location: `http://127.0.0.1:${target.address().port}/elsewhere` });
    response.end();
  });
  await new Promise(resolve => redirector.listen(0, '127.0.0.1', resolve));
  try {
    const store = new CloudTasksStore();
    store.createQueue({ projectId: 'p', location: 'l', queueId: 'q' });
    store.createTask({ projectId: 'p', location: 'l', queueId: 'q', task: { name: 't1', httpRequest: { url: `http://127.0.0.1:${redirector.address().port}/r` } } });
    const task = await store.runTask({ projectId: 'p', location: 'l', queueId: 'q', taskId: 't1' });
    assert.equal(task.lastAttempt.responseStatus.code, 302);
    assert.equal(task.status, 'FAILED');
    assert.equal(forwarded, 0);
  } finally {
    redirector.close();
    target.close();
  }
});

test('GCP listener rejects browser requests from other origins', async () => {
  const allowed = createOriginAllowlist({ env: { GLOBALSTACK_ALLOWED_ORIGINS: 'https://console.dev.test' } });
  for (const origin of [undefined, 'http://localhost:3000', 'http://127.0.0.1:8080', 'http://[::1]', 'https://console.dev.test']) {
    assert.equal(allowed(origin, 'localhost:8765'), true, String(origin));
  }
  assert.equal(allowed('http://storage.googleapis.com', 'storage.googleapis.com'), true);
  for (const origin of ['https://evil.example', 'null', 'https://evil.googleapis.com', 'http://169.254.169.254']) {
    assert.equal(allowed(origin, 'localhost:8765'), false, origin);
  }

  const runtime = await listen({ port: 0 });
  try {
    await send(runtime, '/v2/projects/p/locations/l/queues?queueId=q', 'localhost', { method: 'POST', body: {} });
    const rejected = await send(runtime, '/v2/projects/p/locations/l/queues/q/tasks', '127.0.0.1', {
      method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'text/plain' },
      body: { task: { name: 'projects/p/locations/l/queues/q/tasks/t1', httpRequest: { url: 'http://127.0.0.1:1/' } } },
    });
    assert.equal(rejected.status, 403);
    assert.match(rejected.body.error.message, /GLOBALSTACK_ALLOWED_ORIGINS/);
    const fromLocalPage = await send(runtime, '/v2/projects/p/locations/l/queues/q', '127.0.0.1', { headers: { origin: 'http://localhost:3000' } });
    assert.equal(fromLocalPage.status, 200);
    const task = await send(runtime, '/v2/projects/p/locations/l/queues/q/tasks/t1', '127.0.0.1');
    assert.equal(task.status, 404);
  } finally {
    await runtime.close();
  }
});
