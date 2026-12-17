// Stress only the control plane. All servers share a process and event loop.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createArmServer } from '../../packages/azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../packages/core/src/resource-store.mjs';

const count = Number(process.argv[2] ?? 32);
if (!Number.isSafeInteger(count) || count < 2) throw new Error('Specify at least two instances');
const path = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/shared?api-version=2022-09-01';
const servers = [];
async function request(index, method, expected) {
  const url = `http://127.0.0.1:${servers[index].address().port}${path}`;
  const response = await fetch(url, {
    method, signal: AbortSignal.timeout(60000),
    headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json', connection: 'close' },
    body: method === 'PUT' ? JSON.stringify({ location: 'eastus', tags: { owner: String(index) } }) : undefined,
  });
  const text = await response.text();
  assert.ok(expected.includes(response.status), `${method} instance ${index}: ${response.status} ${text}`);
  if (method === 'GET' && response.ok) assert.equal(JSON.parse(text).tags.owner, String(index));
}

async function phase(operation) {
  const outcomes = await Promise.allSettled(servers.map((_, i) => operation(i)));
  const failed = outcomes.filter(result => result.status === 'rejected');
  if (failed.length) throw new AggregateError(failed.slice(0, 3).map(result => result.reason), `${failed.length} failures`);
}

try {
  for (let i = 0; i < count; i++) {
    const server = createArmServer({ store: new ResourceStore() });
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  }
  await phase(i => request(i, 'PUT', [201]));
  await phase(i => request(i, 'GET', [200]));
  await phase(i => i % 2 === 0 && request(i, 'DELETE', [200, 202]));
  await phase(i => request(i, 'GET', i % 2 === 0 ? [404] : [200]));
  await phase(i => i % 2 === 0 && request(i, 'PUT', [201]));
  await phase(i => request(i, 'GET', [200]));
  console.log(JSON.stringify({ instances: count, scope: 'ARM resource groups', ...process.resourceUsage() }));
} finally {
  for (const server of servers) {
    server.close();
    server.closeAllConnections();
  }
}

