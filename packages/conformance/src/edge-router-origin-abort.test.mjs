import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer, request } from 'node:http';
import { createFlowRecorder } from '../../azure-data-plane/src/flow-recorder.mjs';
import { EdgeRouter } from '../../azure-data-plane/src/edge-router.mjs';

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return server.address().port;
}

test('Edge router closes the client response when the origin drops the connection mid-body', async t => {
  let originSocket;
  const originPort = await listen(t, createServer((_req, res) => {
    originSocket = res.socket;
    res.writeHead(200, { 'content-length': '100' });
    res.write('partial');
  }));
  const hops = [];
  const router = new EdgeRouter({ flow: Object.assign(createFlowRecorder(), { record: hop => hops.push(hop) }) });
  router.registerEndpoint({ endpointName: 'shop', hostName: 'shop.azurefd.net', kind: 'frontdoor', proxyMode: 'http-forward',
    origins: [{ name: 'origin', hostName: '127.0.0.1', httpPort: originPort }] });
  const edgePort = await listen(t, createServer(router.handler()));

  const outcome = await new Promise(resolve => {
    const req = request({ host: '127.0.0.1', port: edgePort, path: '/catalog', headers: { host: 'shop.azurefd.net' } }, res => {
      // Bounded wait: without the fix the response stays open and never ends.
      const timer = setTimeout(() => { req.destroy(); resolve('open'); }, 2000).unref();
      const closed = () => { clearTimeout(timer); resolve('closed'); };
      res.once('data', () => originSocket.destroy());
      res.once('error', closed);
      res.once('close', closed);
    });
    req.once('error', () => resolve('closed'));
    req.end();
  });
  assert.equal(outcome, 'closed');
  assert.deepEqual(hops.filter(hop => hop.kind === 'edge-origin').map(hop => hop.status), [502]);
});
