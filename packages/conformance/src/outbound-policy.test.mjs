import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { outboundLine } from '../../../apps/emulator/cli.mjs';
import { canonicalHost, createOutboundPolicy, normalizeAddress, outboundSettings } from '../../azure-data-plane/src/outbound-policy.mjs';

const context = { feature: 'test', resourceId: 'resource-1' };
const names = { 'loop.example': ['127.0.0.1'], 'meta.example': ['169.254.169.254'], 'mixed.example': ['127.0.0.1', '10.1.2.3'], 'api.example.com': ['127.0.0.1'],
  'a.internal.example': ['127.0.0.1'], 'private.example': ['10.9.9.9'], 'mapped.example': ['::ffff:169.254.169.254'], localhost: ['127.0.0.1'], 'storage.localhost': ['127.0.0.1'] };

function policy(t, value, options = {}) {
  const lines = [], queries = [];
  const created = createOutboundPolicy({ ...outboundSettings(value === undefined ? {} : { GLOBALSTACK_OUTBOUND: value }), log: line => lines.push(line),
    lookup: async host => { queries.push(host); return (names[host] ?? []).map(address => ({ address, family: address.includes(':') ? 6 : 4 })); }, interfaces: () => ['192.0.2.10'], ...options });
  t.after(() => created.close());
  return Object.assign(created, { lines, queries });
}
const refused = (promise, reason) => assert.rejects(promise, error => error.code === 'EOUTBOUNDREFUSED' && (!reason || reason.test(error.reason)));

async function listen(server, t) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return server.address().port;
}
const viaRequest = (instance, target, options = {}) => new Promise(resolve => {
  const request = instance.request(target, { outbound: context, ...options }, response => {
    let text = '';
    response.setEncoding('utf8').on('data', chunk => { text += chunk; }).on('end', () => resolve({ status: response.statusCode, text }));
  });
  request.on('error', error => resolve({ error }));
  request.end();
});

test('the setting is parsed and an invalid value names what is accepted', () => {
  assert.deepEqual(outboundSettings({}), { mode: 'open', entries: [], defaulted: true });
  assert.deepEqual(outboundSettings({ GLOBALSTACK_GRADER_PORT: 'off' }), { mode: 'open', entries: [], defaulted: true });
  assert.deepEqual(outboundSettings({ GLOBALSTACK_GRADER_PORT: '10020' }), { mode: 'local', entries: [], defaulted: true });
  assert.deepEqual(outboundSettings({ GLOBALSTACK_GRADER_PORT: '10020', GLOBALSTACK_OUTBOUND: 'open' }), { mode: 'open', entries: [], defaulted: false });
  for (const mode of ['open', 'local', 'deny']) assert.equal(outboundSettings({ GLOBALSTACK_OUTBOUND: mode }).mode, mode);
  const allow = outboundSettings({ GLOBALSTACK_OUTBOUND: 'allow: api.example.com, *.internal.example ,10.0.0.0/8,[fd00::1]:8443,127.0.0.1:9000,fd12::/16' });
  assert.equal(allow.mode, 'allow');
  assert.deepEqual(allow.entries.map(entry => [entry.text, entry.port]), [['api.example.com', null], ['*.internal.example', null], ['10.0.0.0/8', null],
    ['[fd00::1]:8443', 8443], ['127.0.0.1:9000', 9000], ['fd12::/16', null]]);
  for (const value of ['closed', 'Open', 'allow', 'allow:', 'allow: ,', 'allow:10.0.0.0/33', 'allow:127.1', 'allow:host:port', 'allow:http://example.com', 'allow:a b', 'allow:host:0', 'allow:*']) {
    assert.throws(() => outboundSettings({ GLOBALSTACK_OUTBOUND: value }), /GLOBALSTACK_OUTBOUND must be "open", "local", "deny" or "allow:"/, value);
  }
});

test('hosts and addresses are compared in one spelling', () => {
  for (const spelling of ['127.0.0.1', '2130706433', '0x7f000001', '0x7f.0.0.1', '0177.0.0.1', '017700000001', '127.1', '127.0.0.1.']) assert.equal(canonicalHost(spelling), '127.0.0.1', spelling);
  assert.equal(canonicalHost('LocalHost.'), 'localhost');
  assert.equal(canonicalHost('[::1]'), '::1');
  for (const text of ['', 'a/b', 'user@host', 'host:80', 'a b']) assert.equal(canonicalHost(text), null, text);
  assert.deepEqual(normalizeAddress('::ffff:127.0.0.1'), { address: '127.0.0.1', family: 'ipv4' });
  assert.deepEqual(normalizeAddress('::ffff:a9fe:a9fe'), { address: '169.254.169.254', family: 'ipv4' });
  assert.equal(normalizeAddress('64:ff9b::a9fe:a9fe').embedded, '169.254.169.254');
  assert.equal(normalizeAddress('fe80::1%eth0').address, 'fe80:0:0:0:0:0:0:1');
  assert.equal(normalizeAddress('localhost'), null);
});

test('open mode allows any destination except metadata addresses and the grader port', async t => {
  const open = policy(t, 'open', { graderPorts: () => [4790] });
  assert.deepEqual(await open.check('93.184.216.34', 443), [{ address: '93.184.216.34', family: 4 }]);
  assert.deepEqual(await open.check('private.example', 80), [{ address: '10.9.9.9', family: 4 }]);
  assert.deepEqual(await open.check('127.0.0.1', 4791), [{ address: '127.0.0.1', family: 4 }]);
  for (const host of ['169.254.169.254', '169.254.0.1', '0xa9fea9fe', '2852039166', '0251.0376.0251.0376', '169.254.169.254.', '[fe80::1]', 'fe80::1%eth0', 'fd00:ec2::254',
    '::ffff:169.254.169.254', '[::ffff:a9fe:a9fe]', '64:ff9b::a9fe:a9fe', 'meta.example', 'mapped.example']) {
    await refused(open.check(host, 80), /metadata/);
  }
  for (const host of ['127.0.0.1', 'localhost', '127.9.9.9', '0.0.0.0', '::1', '::', '::ffff:127.0.0.1', '2130706433', '192.0.2.10', 'loop.example']) await refused(open.check(host, 4790), /grader/);
  assert.equal((await open.check('192.0.2.11', 4790)).length, 1);
  await refused(open.check('bad host', 80), /valid/);
  await refused(open.check('127.0.0.1', 0), /valid/);
  await assert.rejects(open.check('missing.example', 80), { code: 'ENOTFOUND' });
});

test('the unset default is open, and local when the grader interface is on', async t => {
  const plain = policy(t, undefined);
  assert.equal(plain.mode, 'open');
  assert.equal((await plain.check('private.example', 80)).length, 1);
  await refused(plain.check('169.254.169.254', 80), /metadata/);
  const graded = createOutboundPolicy(outboundSettings({ GLOBALSTACK_GRADER_PORT: '4790' }));
  t.after(() => graded.close());
  assert.equal(graded.mode, 'local');
  assert.equal(graded.summary().defaulted, true);
});

test('local mode allows loopback and own listeners and resolves no outside name', async t => {
  const local = policy(t, 'local', { graderPorts: () => [4790], ownPorts: () => [4770, 4790] });
  for (const host of ['127.0.0.1', '127.8.8.8', '::1', 'localhost', 'storage.localhost', '0x7f000001', '::ffff:127.0.0.1']) assert.equal((await local.check(host, 8080)).length, 1, host);
  assert.equal((await local.check('192.0.2.10', 4770)).length, 1);
  await refused(local.check('192.0.2.10', 8080), /local/);
  await refused(local.check('192.0.2.10', 4790), /grader/);
  await refused(local.check('127.0.0.1', 4790), /grader/);
  for (const host of ['10.0.0.1', '93.184.216.34', '169.254.169.254', 'fd00::1']) await refused(local.check(host, 80));
  local.queries.length = 0;
  for (const host of ['loop.example', 'private.example']) await refused(local.check(host, 80), /local/);
  assert.deepEqual(local.queries, []);
});

test('deny mode refuses everything without resolving', async t => {
  const deny = policy(t, 'deny');
  for (const host of ['127.0.0.1', 'localhost', 'loop.example', '93.184.216.34']) await refused(deny.check(host, 80), /off/);
  assert.deepEqual(deny.queries, []);
});

test('an allow list matches names, suffixes, addresses, ranges and ports', async t => {
  const allow = policy(t, 'allow:api.example.com,*.internal.example,10.0.0.0/8,fd12::/16,192.0.2.7,loop.example:8443', { graderPorts: () => [4790] });
  assert.equal((await allow.check('api.example.com', 443)).length, 1);
  assert.equal((await allow.check('API.Example.com.', 443)).length, 1);
  assert.equal((await allow.check('a.internal.example', 80)).length, 1);
  assert.equal((await allow.check('10.200.1.1', 80)).length, 1);
  assert.equal((await allow.check('::ffff:10.1.1.1', 80)).length, 1);
  assert.equal((await allow.check('fd12:3456::1', 80)).length, 1);
  assert.equal((await allow.check('192.0.2.7', 80)).length, 1);
  assert.equal((await allow.check('loop.example', 8443)).length, 1);
  await refused(allow.check('loop.example', 80), /allow list/);
  allow.queries.length = 0;
  for (const host of ['internal.example', 'evilapi.example.com', 'api.example.com.evil.example', 'private.example']) await refused(allow.check(host, 80), /allow list/);
  assert.deepEqual(allow.queries, []);
  for (const host of ['11.0.0.1', '192.0.2.8', '127.0.0.1', 'localhost', 'fd13::1']) await refused(allow.check(host, 80), /allow list/);
});

test('metadata addresses and the grader port need an address entry of their own', async t => {
  const byName = policy(t, 'allow:meta.example,*.example,127.0.0.1,loop.example', { graderPorts: () => [4790] });
  await refused(byName.check('meta.example', 80), /metadata/);
  await refused(byName.check('mapped.example', 80), /metadata/);
  await refused(byName.check('127.0.0.1', 4790), /grader/);
  await refused(byName.check('loop.example', 4790), /grader/);
  assert.equal((await byName.check('127.0.0.1', 8080)).length, 1);
  const explicit = policy(t, 'allow:169.254.169.254,meta.example,127.0.0.1:4790', { graderPorts: () => [4790] });
  assert.equal((await explicit.check('169.254.169.254', 80)).length, 1);
  assert.equal((await explicit.check('meta.example', 80)).length, 1);
  assert.equal((await explicit.check('127.0.0.1', 4790)).length, 1);
  await refused(explicit.check('169.254.169.253', 80), /metadata/);
  const range = policy(t, 'allow:169.254.0.0/16,fe80::/10');
  assert.equal((await range.check('169.254.10.10', 80)).length, 1);
  assert.equal((await range.check('fe80::1', 80)).length, 1);
});

test('every resolved address is checked, not only the first', async t => {
  const local = policy(t, 'local');
  names['mixed.localhost'] = ['127.0.0.1', '10.1.2.3'];
  names['meta.localhost'] = ['127.0.0.1', '169.254.169.254'];
  await refused(local.check('mixed.localhost', 80), /local/);
  await refused(policy(t, 'open').check('meta.localhost', 80), /metadata/);
});

test('a request connects to the address that was checked', async t => {
  const port = await listen(createServer((req, res) => res.end(`host ${req.headers.host}`)), t);
  let answers = 0;
  const pinned = policy(t, 'local', { lookup: async () => { answers += 1; return [{ address: answers > 2 ? '10.255.255.1' : '127.0.0.1', family: 4 }]; } });
  // The names do not exist in DNS, so a reply proves the connection used the answer that was checked.
  assert.deepEqual(await viaRequest(pinned, `http://pinned.localhost:${port}/`), { status: 200, text: `host pinned.localhost:${port}` });
  assert.equal(answers, 1);
  const fetched = await pinned.fetch(`http://fetched.localhost:${port}/`, { outbound: context });
  assert.equal(await fetched.text(), `host fetched.localhost:${port}`);
  assert.equal(answers, 2);
  // A later answer that changed is checked on its own and never connected to.
  assert.equal((await viaRequest(pinned, `http://rebound.localhost:${port}/`, { agent: false })).error?.code, 'EOUTBOUNDREFUSED');
  await assert.rejects(pinned.fetch(`http://moved.localhost:${port}/`, { outbound: context }), error => error.cause?.code === 'EOUTBOUNDREFUSED');
  assert.equal(answers, 4);
});

test('a refused request fails with an error event and is counted and logged without the path', async t => {
  let hits = 0;
  const port = await listen(createServer((_req, res) => { hits += 1; res.end('ok'); }), t);
  const guarded = policy(t, 'open', { graderPorts: () => [port] });
  for (const target of [`http://127.0.0.1:${port}/secret/path?sig=abc`, `http://localhost:${port}/secret/path`, `http://2130706433:${port}/`, `http://[::ffff:127.0.0.1]:${port}/`]) {
    const result = await viaRequest(guarded, target, { headers: { authorization: 'Bearer secret-token' } });
    assert.equal(result.error?.code, 'EOUTBOUNDREFUSED', target);
  }
  await assert.rejects(guarded.fetch(`http://127.0.0.1:${port}/secret/path?sig=abc`, { outbound: { feature: 'other', resourceId: 'resource-2' } }),
    error => error.message === 'fetch failed' && error.cause.code === 'EOUTBOUNDREFUSED');
  assert.equal(hits, 0);
  assert.deepEqual(guarded.summary().refused, { count: 5, byFeature: { other: 1, test: 4 } });
  assert.equal(guarded.lines.length, 5);
  assert.equal(guarded.lines[0], `[globalstack] outbound: refused test call of resource-1 to 127.0.0.1:${port} (grader listener)`);
  assert.match(guarded.lines[4], /refused other call of resource-2 to 127\.0\.0\.1:\d+ /);
  for (const line of guarded.lines) assert.doesNotMatch(line, /secret|sig=|Bearer/);
  guarded.resetCounts();
  assert.deepEqual(guarded.summary().refused, { count: 0, byFeature: {} });
});

test('every redirect hop is checked again', async t => {
  let hits = 0;
  const grader = await listen(createServer((_req, res) => { hits += 1; res.end('grader'); }), t);
  const port = await listen(createServer((req, res) => {
    if (req.url === '/metadata') return res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' }).end();
    if (req.url === '/grader') return res.writeHead(307, { location: `http://127.0.0.1:${grader}/grader/v1/summary` }).end();
    if (req.url === '/name') return res.writeHead(302, { location: `http://meta.example:${grader}/` }).end();
    if (req.url === '/next') return res.writeHead(302, { location: '/done' }).end();
    return res.end('done');
  }), t);
  const open = policy(t, 'open', { graderPorts: () => [grader] });
  assert.equal(await (await open.fetch(`http://127.0.0.1:${port}/next`, { outbound: context })).text(), 'done');
  for (const path of ['/metadata', '/grader', '/name']) {
    await assert.rejects(open.fetch(`http://127.0.0.1:${port}${path}`, { outbound: context }), error => error.cause?.code === 'EOUTBOUNDREFUSED', path);
  }
  assert.equal(hits, 0);
  assert.deepEqual(open.summary().refused.byFeature, { test: 3 });
  // The request wrapper does not follow redirects: the caller sees the 3xx response.
  assert.equal((await viaRequest(open, `http://127.0.0.1:${port}/metadata`)).status, 302);
});

test('the start banner names a mode other than open', () => {
  assert.match(outboundLine({ mode: 'local', defaulted: true }), /local \(only loopback and this instance's own listeners\)\. This is the default while the grader interface is on/);
  assert.match(outboundLine({ mode: 'deny', defaulted: false }), /deny \(none\)\. Set by GLOBALSTACK_OUTBOUND\./);
  assert.match(outboundLine({ mode: 'allow', defaulted: false, allow: ['10.0.0.0/8', 'api.example.com'] }), /allow list \(10\.0\.0\.0\/8, api\.example\.com\)/);
});

test('unresolved Azure gateway targets require explicit outbound policy before DNS', async t => {
  const implicit = policy(t);
  for (const feature of ['apiManagement', 'frontDoor']) {
    for (const host of ['absent.search.windows.net.', 'example.openai.azure.com', 'app.azurewebsites.net']) {
      const result = await viaRequest(implicit, 'https://' + host, { outbound: { feature, resourceId: 'test' } });
      assert.equal(result.error.code, 'EOUTBOUNDREFUSED');
      assert.match(result.error.message, /GLOBALSTACK_OUTBOUND/);
    }
  }
  assert.deepEqual(implicit.queries, []);
});
