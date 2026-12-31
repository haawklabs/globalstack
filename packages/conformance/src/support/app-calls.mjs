import assert from 'node:assert/strict';
import { request } from 'node:https';

/** Calls a wired endpoint of an app platform the way the app does, and checks what is recorded and covered. */
export async function checkAppCalls({ flow, platform, endpoint, ca, app, covered, uncovered }) {
  const url = new URL('/orders/messages?peekonly=true', endpoint), covers = (source, target) => flow.coveredFrom(source, target) < Infinity;
  await new Promise((resolve, reject) => {
    request(url, { ca, lookup: (_host, options, callback) => (options.all ? callback(null, [{ address: '127.0.0.1', family: 4 }]) : callback(null, '127.0.0.1', 4)) },
      res => res.resume().on('end', resolve)).on('error', reject).end();
  });
  while (flow.running().length) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(flow.list().map(hop => [hop.from, hop.to, hop.method, hop.path, hop.status]), [[app, url.hostname, 'GET', '/orders/messages', 200]]);
  for (const host of covered) assert.equal(covers(app, host), true, host);
  for (const host of uncovered) assert.equal(covers(app, host), false, host);
  assert.equal(covers('client', covered[0]), false);
  await platform.dispose();
  assert.equal(covers(app, covered[0]), false);
}
