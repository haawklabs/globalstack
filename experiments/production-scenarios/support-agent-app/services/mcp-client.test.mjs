import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { createMcpClient } from './clients.mjs';

test('the MCP client starts a new session after the host restarts', async t => {
  let sessions = new Set(), next = 0, tools = 0;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk)).on('end', () => {
      const message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const reply = (status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(body ? JSON.stringify(body) : ''); };
      if (message.method === 'initialize') { const id = `s${++next}`; sessions.add(id); return reply(200, { jsonrpc: '2.0', id: message.id, result: {} }, { 'mcp-session-id': id }); }
      if (!sessions.has(req.headers['mcp-session-id'])) return reply(500);
      if (message.method === 'notifications/initialized') return reply(202);
      tools++;
      return reply(200, { jsonrpc: '2.0', id: message.id, result: { structuredContent: { ok: true } } });
    });
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const client = createMcpClient({ url: `http://127.0.0.1:${server.address().port}/mcp`, audience: 'api://tools', getToken: async () => 'token' });
  assert.deepEqual(await client.callTool('lookup_customer', { customerId: 'C001' }), { ok: true });
  sessions = new Set();
  assert.deepEqual(await client.callTool('lookup_customer', { customerId: 'C001' }), { ok: true });
  assert.equal(next, 2);
  assert.equal(tools, 2);
});
