import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { attachAzureProxy } from '../../../apps/emulator/azure-proxy.mjs';
import { createOutboundPolicy, outboundSettings } from '../../azure-data-plane/src/outbound-policy.mjs';
import { createLocalCertificate } from '../../core/src/local-certificate.mjs';

function sendConnect(port, authority) {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    let data = '';
    socket.on('data', chunk => {
      data += chunk.toString('utf8');
      if (data.includes('\r\n\r\n')) {
        socket.destroy();
        resolve(data.split('\r\n')[0]);
      }
    });
    socket.on('error', reject);
  });
}

test('azure proxy enforces GLOBALSTACK_OUTBOUND on pass-through CONNECT tunnels', async t => {
  const { key } = createLocalCertificate();
  const server = createServer((_req, res) => { res.writeHead(200); res.end('ok'); });
  const outboundPolicy = createOutboundPolicy({ ...outboundSettings({ GLOBALSTACK_OUTBOUND: 'deny' }), log: () => {} });
  attachAzureProxy(server, { key, handler: server.listeners('request')[0], localPort: () => server.address().port,
    passThrough: true, outboundPolicy });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const port = server.address().port;
  assert.match(await sendConnect(port, 'example.com:443'), /^HTTP\/1\.1 403 Forbidden/);
  assert.match(await sendConnect(port, 'management.azure.com:443'), /^HTTP\/1\.1 200 Connection Established/);
});

test('proxy reports a lookup failure separately from a policy refusal', async t => {
  const { key } = createLocalCertificate();
  const server = createServer();
  const outboundPolicy = { async check() { throw new Error('lookup failed'); } };
  attachAzureProxy(server, { key, localPort: () => server.address().port, outboundPolicy });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  assert.equal(await sendConnect(server.address().port, 'example.invalid:443'), 'HTTP/1.1 502 Bad Gateway');
});
