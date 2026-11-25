import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { containerAppIngressTimeoutMs } from '../../azure-data-plane/src/container-app-router.mjs';
import { forwardNativeFunction } from '../../azure-data-plane/src/native-functions-worker.mjs';

test('Container Apps ingress allows Azure\'s 240 second request window and enforces the configured limit', async t => {
  assert.equal(containerAppIngressTimeoutMs, 240000);
  const servers = [];
  t.after(async () => { for (const server of servers) { server.closeAllConnections(); await new Promise(done => server.close(done)); } });
  const listen = async server => { servers.push(server); await new Promise(done => server.listen(0, '127.0.0.1', done)); return server.address().port; };
  const slow = await listen(createServer((_req, res) => setTimeout(() => res.end('late'), 400)));
  const ingress = timeoutMs => listen(createServer((req, res) => forwardNativeFunction(req, res, `http://127.0.0.1:${slow}`, { kind: 'ContainerApp', timeoutMs })));
  const cut = await fetch(`http://127.0.0.1:${await ingress(100)}/`);
  assert.equal((await cut.json()).error.code, 'NativeContainerAppWorkerTimeout');
  const served = await fetch(`http://127.0.0.1:${await ingress(5000)}/`);
  assert.deepEqual([served.status, await served.text()], [200, 'late']);
});
