import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { answered } from './support/activity.mjs';
import { fileURLToPath } from 'node:url';
import { checks, runDoctor, systemContext } from '../../../apps/emulator/doctor.mjs';
import { helpText, startEnvironment } from '../../../apps/emulator/cli.mjs';
import { configuredHost, endpointDefinitions, graderEnabled } from '../../../apps/emulator/endpoints.mjs';
import { activityRequests, createActivityLog, graderSettings, principalOf, recordedTarget, verifyActivityPage } from '../../../apps/emulator/grader.mjs';
import { fixedPorts } from './support/fixed-ports.mjs';

const token = 'grader-test-'.padEnd(40, 'x');
const subscriptionId = '00000000-0000-0000-0000-000000000000';
const group = `/subscriptions/${subscriptionId}/resourceGroups/grader-check`;
const account = `${group}/providers/Microsoft.Storage/storageAccounts/gradercheck01`;
const server = fileURLToPath(new URL('../../../apps/emulator/server.mjs', import.meta.url));
const cli = fileURLToPath(new URL('../../../bin/globalstack.mjs', import.meta.url));
const randomPorts = Object.fromEntries(endpointDefinitions.map(({ env }) => [env, env === 'GLOBALSTACK_IOTHUB_MQTT_PORT' ? 'off' : '0']));
const sha256 = text => createHash('sha256').update(text).digest('hex');
const jwt = claims => `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;

async function start(t, extra = {}) {
  const child = fork(server, [], { silent: true, env: await fixedPorts({ PATH: process.env.PATH, HOME: process.env.HOME, ...randomPorts, ...extra }) });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
  child.stdout.resume();
  const exited = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); await exited; });
  const ready = await Promise.race([once(child, 'message').then(([message]) => message), exited.then(([code]) => ({ type: 'exit', code }))]);
  if (ready.type !== 'ready') return { exit: ready, stderr };
  const request = async (port, method, path, { headers = {}, body } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, ...(body === undefined ? {} : { body }) });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: response.status, text, json, headers: response.headers };
  };
  const arm = (method, path, body, authorization = 'Bearer globalstack-local-token') => request(ready.ports.arm, method, path,
    { headers: { authorization, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const grader = (method, path, authorization = `Bearer ${token}`) => request(ready.ports.grader, method, path, authorization ? { headers: { authorization } } : {});
  return { ports: ready.ports, tls: ready.tls, request, arm, grader };
}

async function activity(grader) {
  const entries = [];
  let after = 0, previousHash = null, page;
  do {
    page = (await grader('GET', `/grader/v1/activity?after=${after}&limit=7`)).json;
    assert.ok(verifyActivityPage(page), `page after ${after} does not verify`);
    if (previousHash !== null) assert.equal(page.previousHash, previousHash);
    entries.push(...page.entries);
    previousHash = page.entries.at(-1)?.hash ?? page.previousHash;
    after = page.nextAfter;
  } while (after !== null);
  return { ...page, entries: answered(entries), raw: entries };
}

test('the grader is off unless its port is set, and needs a long token', () => {
  assert.equal(graderSettings({}), null);
  assert.equal(graderSettings({ GLOBALSTACK_GRADER_PORT: 'off', GLOBALSTACK_GRADER_TOKEN: token }), null);
  assert.equal(graderSettings({ GLOBALSTACK_GRADER_PORT: '', GLOBALSTACK_GRADER_TOKEN: token }), null);
  assert.equal(graderSettings({ GLOBALSTACK_GRADER_TOKEN: token, GLOBALSTACK_ALLOW_AGENT_ADMIN: '1' }), null);
  assert.throws(() => graderSettings({ GLOBALSTACK_GRADER_PORT: '10020' }), /GLOBALSTACK_GRADER_TOKEN must hold a secret of at least 32/);
  assert.throws(() => graderSettings({ GLOBALSTACK_GRADER_PORT: '10020', GLOBALSTACK_GRADER_TOKEN: 'x'.repeat(31) }), /at least 32/);
  assert.throws(() => graderSettings({ GLOBALSTACK_GRADER_PORT: '10020', GLOBALSTACK_GRADER_TOKEN: `${'x'.repeat(31)} y` }), /without spaces/);
  assert.throws(() => graderSettings({ GLOBALSTACK_GRADER_PORT: 'grader', GLOBALSTACK_GRADER_TOKEN: token }), /must be a port number/);
  for (const limit of ['0', '-1', '1.5', 'many']) {
    assert.throws(() => graderSettings({ GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token, GLOBALSTACK_GRADER_ACTIVITY_LIMIT: limit }), /ACTIVITY_LIMIT/);
  }
  assert.deepEqual(graderSettings({ GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: 'x'.repeat(32) }), { token: 'x'.repeat(32), limit: 200000, maxBytes: 33554432, whenFull: 'refuse', snapshotLimit: 16, allowAgentAdmin: false });
  assert.deepEqual(graderSettings({ GLOBALSTACK_GRADER_PORT: '10020', GLOBALSTACK_GRADER_TOKEN: token, GLOBALSTACK_GRADER_ACTIVITY_LIMIT: '50', GLOBALSTACK_GRADER_ACTIVITY_BYTES: '4096', GLOBALSTACK_GRADER_ACTIVITY_FULL: 'drop', GLOBALSTACK_ALLOW_AGENT_ADMIN: '1' }),
    { token, limit: 50, maxBytes: 4096, whenFull: 'drop', snapshotLimit: 16, allowAgentAdmin: true });
  for (const bad of [{ GLOBALSTACK_GRADER_ACTIVITY_BYTES: '0' }, { GLOBALSTACK_GRADER_ACTIVITY_BYTES: 'many' }, { GLOBALSTACK_GRADER_ACTIVITY_FULL: 'roll' }, { GLOBALSTACK_GRADER_ACTIVITY_FULL: '' },
    { GLOBALSTACK_GRADER_ACTIVITY_LIMIT: '4' }, { GLOBALSTACK_GRADER_ACTIVITY_BYTES: '65535' }]) {
    assert.throws(() => graderSettings({ GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token, ...bad }), /GLOBALSTACK_GRADER_ACTIVITY_(BYTES|FULL)/);
  assert.equal(graderSettings({ GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token, GLOBALSTACK_GRADER_ACTIVITY_LIMIT: '5', GLOBALSTACK_GRADER_ACTIVITY_BYTES: '65536' }).limit, 5);
  // A long target is cut to a copy, not to a slice that holds the whole target.
  const cut = recordedTarget(`/${'a'.repeat(9000)}`, `/${'a'.repeat(9000)}`);
  assert.deepEqual([cut.path.length, cut.truncated, cut.path === `/${'a'.repeat(2047)}`], [2048, true, true]);
  }
  for (const limit of ['-1', '1.5', 'many']) {
    assert.throws(() => graderSettings({ GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token, GLOBALSTACK_GRADER_SNAPSHOT_LIMIT: limit }), /SNAPSHOT_LIMIT/);
  }
  assert.equal(graderSettings({ GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token, GLOBALSTACK_GRADER_SNAPSHOT_LIMIT: '2' }).snapshotLimit, 2);
  assert.equal(graderSettings({ GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token, GLOBALSTACK_ALLOW_AGENT_ADMIN: 'true' }).allowAgentAdmin, false);
});

test('the grader listener is not a default endpoint and does not follow the shared host or random ports', async () => {
  assert.ok(!endpointDefinitions.some(definition => definition.name === 'grader'));
  assert.equal(graderEnabled({}), false);
  assert.equal(graderEnabled({ GLOBALSTACK_GRADER_PORT: '0' }), true);
  assert.equal(configuredHost('grader', { GLOBALSTACK_HOST: '0.0.0.0', GLOBALSTACK_ARM_HOST: '0.0.0.0' }), '127.0.0.1');
  assert.equal(configuredHost('grader', { GLOBALSTACK_HOST: '0.0.0.0', GLOBALSTACK_GRADER_HOST: '10.0.0.5' }), '10.0.0.5');
  const environment = startEnvironment({ host: '0.0.0.0', 'random-ports': true }, {});
  assert.ok(!Object.keys(environment).some(name => name.includes('GRADER')));
  assert.ok(helpText('start').includes('GLOBALSTACK_GRADER_PORT'));

  const ports = [];
  const context = env => systemContext({ env, nodeVersion: '22.23.0', home: '/data', health: async () => null, portFree: async (port, host) => { ports.push(`${host}:${port}`); return true; },
    run: async () => ({ code: 0, stdout: '', stderr: '' }), read: async () => null });
  const portCheck = checks.filter(check => check.id === 'ports.free');
  await runDoctor(context({}), portCheck);
  assert.equal(ports.length, endpointDefinitions.length - 1);
  ports.length = 0;
  await runDoctor(context({ GLOBALSTACK_HOST: '0.0.0.0', GLOBALSTACK_GRADER_PORT: '10020' }), portCheck);
  assert.equal(ports.length, endpointDefinitions.length);
  assert.ok(ports.includes('127.0.0.1:10020'));
});

test('recorded paths keep the query string without credential values', () => {
  const recordedPath = target => recordedTarget(target, null).path;
  assert.equal(recordedPath('/container/blob.txt?sv=2023-11-03&se=2030-01-01&sp=r&sig=AbC%2Fdef%3D&comp=metadata'),
    '/container/blob.txt?sv=2023-11-03&se=2030-01-01&sp=r&sig=REDACTED&comp=metadata');
  assert.equal(recordedPath('/api/hello?code=function-key-value&name=a'), '/api/hello?code=REDACTED&name=a');
  assert.equal(recordedPath('/x?%73ig=hidden&Sig=hidden&subscription-key=hidden&api-key=hidden&access_token=hidden&client_secret=hidden&password=hidden'),
    '/x?%73ig=REDACTED&Sig=REDACTED&subscription-key=REDACTED&api-key=REDACTED&access_token=REDACTED&client_secret=REDACTED&password=REDACTED');
  assert.equal(recordedPath('/subscriptions/s?api-version=2022-09-01&$filter=name eq \'a\''), '/subscriptions/s?api-version=2022-09-01&$filter=name eq \'a\'');
  assert.equal(recordedPath('/plain'), '/plain');
  assert.equal(recordedPath('http://user:hidden@management.azure.com/subscriptions?sig=hidden'), '/subscriptions?sig=REDACTED');
  assert.equal(recordedPath('not a target'), '*');
  assert.equal(recordedPath(`/${'a'.repeat(5000)}`).length, 2048);
});

test('recorded paths hide credentials whatever the parameter is called and keep ordinary parameters', () => {
  const recordedPath = target => recordedTarget(target, null).path;
  for (const name of ['sas', 'SAS', 'sasToken', 'sas_token', 'blobSas', 'pass', 'user-pass', 'dbpass', 'passwd', 'auth', 'x-auth', 'oauth', 'Authorization', 'connectionString', 'connection-string',
    'CONNECTION_STRING', 'connection%20string', 'conn.str', 'secretValue', 'secret_value', 'SECRETVALUE', 'clientSecret', 'password1', 'account.key', 'key2', 'jwt', 'credentials',
    'client_assertion', 'code_verifier', 'authCode', 'Code', 'x-code', '%73as', 'sig[]', 'token[a]', 'code[0]', 'refreshTokens', 'accessKeys', 'secret_values']) {
    assert.equal(recordedPath(`/x?a=1&${name}=hidden&b=2`), `/x?a=1&${name}=REDACTED&b=2`, name);
  }
  const jwt = [{ alg: 'none' }, { oid: 'x' }, 'sig'].map(part => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.'), signed = 'https://a.blob.core.windows.net/c?sv=2023-11-03&sig=hidden';
  for (const value of [encodeURIComponent(signed), encodeURIComponent(encodeURIComponent(signed)), 'SharedAccessSignature%20sr%3Dx%26SIG%3Dhidden',
    'DefaultEndpointsProtocol=https;AccountName=a;AccountKey=hidden==', 'Endpoint%3Dsb%3A%2F%2Fn%2F%3BSharedAccessKeyName%3Dk%3BSharedAccessKey%3Dhidden', 'Server=s;Password=hidden',
    '%ZZ%3Baccountkey%3Dhidden', 'host=h password=hidden', 'Password%20%3D%20hidden', encodeURIComponent('http://localhost/cb?state=1&code=hidden'),
    encodeURIComponent('http://localhost/cb#access_token=hidden'), encodeURIComponent('http://localhost/cb?token[a]=hidden'), encodeURIComponent('{"a":1,"clientSecret": "hidden"}'),
    encodeURIComponent('http://localhost/cb?includeSecrets=true&token=hidden'), jwt, `Bearer%20${jwt}`]) {
    assert.equal(recordedPath(`/x?target=${value}&b=2`), '/x?target=REDACTED&b=2', value);
  }
  for (const name of ['AccountKey', 'accessKey', 'SharedAccessKey', 'api-key', 'x-functions-key', 'functionKey', 'masterKey', 'primary_key', 'secondaryKey', 'subscription-key', 'clientKey', 'encryptionKey', 'primaryKeys',
    'privateKey', 'signingKey', 'secretKey', 'sharedKey', 'Account Key', 'minioAccessKeys']) {
    for (const value of [`a=1;${name}=hidden`, encodeURIComponent(JSON.stringify({ [name]: 'hidden' }))]) assert.equal(recordedPath(`/x?target=${value}`), '/x?target=REDACTED', value);
  }
  for (const pair of ['minioAccessKeys=hidden', 'maxTokens=hidden', 'pass=1234', 'code=123456', 'key=1']) assert.equal(recordedPath(`/x?${pair}`), `/x?${pair.split('=')[0]}=REDACTED`);
  for (const name of ['key', 'PartitionKey']) assert.equal(recordedPath(`/x?${name}=hidden`), `/x?${name}=REDACTED`);
  assert.equal(recordedPath(`/x?${jwt}`), '/x?REDACTED');
  const ordinary = ['api-version=2024-01-01', "$filter=name eq 'sig'", '$filter=principalId%20eq%20%27x%27', '$top=5', '$select=id,name', '$expand=instanceView', '$orderby=name', '$count=true', 'restype=container',
    'comp=list', 'prefix=logs/', 'delimiter=/', 'marker=m', 'maxresults=5', 'include=metadata', 'authorizationId=a', 'authType=b', 'keyName=k', 'keyVersion=1', 'secretName=s', 'skn=policy', 'passThrough=true',
    'bypass=true', 'compass=n', 'statusCode=200', 'errorCode=x', 'code_challenge=c', 'code_challenge_method=S256', 'response_type=code', 'grant_type=client_credentials', 'maxTokens=5', 'design=a', 'timespan=PT1H',
    'NextPartitionKeyName=a', 'popreceipt=r', 'versionid=v', 'snapshot=s', 'sv=2023-11-03', 'sp=r', 'se=2030-01-01', 'resource=https://vault.azure.net', 'query=T | where Password == "x" or sig =~ "y"',
    'redirect_uri=http%3A%2F%2Flocalhost%2Fcb%3Fstate%3D1', 'includeSecrets=false', 'includeCredentials=true', 'token=True', 'max_output_tokens=5', 'max-keys=100', 'maxKeys=100', 'numOfKeys=3', 'total_tokens=9',
    "query=T | extend PartitionKey='west'", 'query=T | extend key=1', 'query=T | summarize key=count()', 'query=T | extend RowKey=1, sort_key=2', 'body=%7B%22maxTokens%22%3A5%7D', 'body=%7B%22key%22%3A%22west%22%2C%22rowKey%22%3A1%7D',
    'next=%2Fa%3FincludeSecrets%3Dtrue%26b%3D1', 'body=%7B%22name%22%3A%22key%22%7D', 'marker=bW9ua2V5key=', 'SharedAccessKeyName=root', 'flag'];
  for (const pair of ordinary) assert.equal(recordedPath(`/x?${pair}`), `/x?${pair}`);
  for (const segment of [jwt, 'sv=1&sig=hidden', 'sig%3Dhidden']) assert.equal(recordedPath(`/a/${segment}/b?c=1`), '/a/REDACTED/b?c=1', segment);
  for (const path of ["/items(PartitionKey='a',RowKey='b')", '/secrets/password/versions', '/a//b/']) assert.equal(recordedPath(path), path);
  for (const text of ['=a'.repeat(8000), '%253D'.repeat(3200), 'eyJ'.repeat(5000), 'key1'.repeat(4000), '[' .repeat(16000)]) {
    const started = performance.now();
    recordedPath(`/${text}?${text}&x=${text}`);
    assert.ok(performance.now() - started < 1000, text.slice(0, 8));
  }
});

test('the principal is the credential kind and the object ID claim, never the credential', () => {
  const of = (headers, url = '/') => principalOf({ headers, url });
  assert.equal(of({}), null);
  assert.deepEqual(of({ authorization: 'Bearer globalstack-local-token' }), { kind: 'bearer' });
  assert.deepEqual(of({ authorization: `Bearer ${jwt({ oid: '11111111-1111-4111-8111-111111111111', sub: 'other' })}` }), { kind: 'bearer', objectId: '11111111-1111-4111-8111-111111111111' });
  assert.deepEqual(of({ authorization: `bearer ${jwt({ oid: 'x'.repeat(500) })}` }), { kind: 'bearer', objectId: 'x'.repeat(128), truncated: true });
  assert.deepEqual(of({ authorization: `Bearer ${jwt({ oid: { nested: true } })}` }), { kind: 'bearer' });
  assert.deepEqual(of({ authorization: 'SharedKey account:c2lnbmF0dXJl' }), { kind: 'sharedKey' });
  assert.deepEqual(of({ authorization: 'SharedAccessSignature sr=a&sig=b' }), { kind: 'sas' });
  assert.deepEqual(of({ authorization: 'HMAC-SHA256 Credential=a&Signature=b' }), { kind: 'hmac' });
  assert.deepEqual(of({ 'api-key': 'secret' }), { kind: 'apiKey' });
  assert.deepEqual(of({}, '/c/b?sv=1&sig=secret'), { kind: 'sas' });
});

test('the activity chain verifies, pages, and detects an edit, a gap or a truncation', () => {
  const log = createActivityLog();
  for (let index = 0; index < 5; index += 1) {
    const { seq } = log.arrive({ listener: 'arm', method: 'GET', path: `/p${index}`, principal: { kind: 'bearer' } });
    log.complete({ arrival: seq, listener: 'arm', status: 200, durationMs: 3, operation: 'read', resourceId: '/r' });
  }
  const all = log.page();
  assert.equal(all.genesis, sha256(`globalstack-grader-activity:${all.chainId}`));
  assert.equal(all.previousHash, all.genesis);
  assert.equal(all.entries[0].hash, sha256(all.genesis + JSON.stringify({ ...all.entries[0], hash: undefined })));
  // A request is two entries. The arrival holds what was asked and by whom; the completion names it and holds what was answered.
  assert.deepEqual(Object.keys(all.entries[0]), ['seq', 'time', 'phase', 'listener', 'method', 'path', 'principal', 'hash']);
  assert.deepEqual(Object.keys(all.entries[1]), ['seq', 'time', 'phase', 'arrival', 'listener', 'status', 'durationMs', 'operation', 'resourceId', 'hash']);
  assert.deepEqual(all.entries.map(entry => [entry.phase, entry.arrival ?? null]).slice(0, 4), [['arrival', null], ['completion', 1], ['arrival', null], ['completion', 3]]);
  assert.deepEqual([log.summary().arrived, log.summary().completed], [5, 5]);
  const { requests, orphans } = activityRequests(all.entries);
  assert.deepEqual([requests.length, orphans], [5, 0]);
  assert.deepEqual({ ...requests[1], time: null, completedAt: null }, { seq: 3, time: null, listener: 'arm', method: 'GET', path: '/p1', principal: { kind: 'bearer' },
    completed: true, status: 200, durationMs: 3, operation: 'read', resourceId: '/r', completedSeq: 4, completedAt: null });
  // An arrival without a completion is a request still open. A completion without its arrival, of another listener or a second one is not joined.
  assert.deepEqual(activityRequests(all.entries.slice(0, 3)).requests.map(request => request.completed), [true, false]);
  assert.equal(activityRequests(all.entries.slice(1)).orphans, 1);
  assert.equal(activityRequests([all.entries[0], { ...all.entries[1], listener: 'blob' }]).orphans, 1);
  assert.equal(activityRequests([all.entries[0], all.entries[1], all.entries[1]]).orphans, 1);
  // An entry of another phase completes nothing, and a completion of another listener does not use up the arrival.
  const forged = activityRequests([all.entries[0], { ...all.entries[1], phase: 'done' }]);
  assert.deepEqual([forged.orphans, forged.requests[0].completed], [1, false]);
  const retried = activityRequests([all.entries[0], { ...all.entries[1], listener: 'blob' }, all.entries[1]]);
  assert.deepEqual([retried.orphans, retried.requests[0].completed, retried.requests[0].status], [1, true, 200]);
  assert.deepEqual([all.count, all.dropped, all.nextAfter, all.entries.length, all.head], [10, 0, null, 10, all.entries[9].hash]);
  assert.ok(verifyActivityPage(all));
  assert.ok(Object.isFrozen(all.entries[0]));

  const first = log.page({ limit: 4 }), second = log.page({ after: first.nextAfter, limit: 4 }), last = log.page({ after: second.nextAfter, limit: 4 });
  assert.deepEqual([first.nextAfter, second.nextAfter, last.nextAfter], [4, 8, null]);
  assert.deepEqual([second.previousHash, last.previousHash], [first.entries[3].hash, second.entries[3].hash]);
  assert.ok(verifyActivityPage(first) && verifyActivityPage(second) && verifyActivityPage(last));
  const beyond = log.page({ after: 99 });
  assert.deepEqual([beyond.entries.length, beyond.previousHash, verifyActivityPage(beyond)], [0, all.head, true]);

  const copy = () => JSON.parse(JSON.stringify(all));
  const edited = copy(); edited.entries[3].status = 500;
  const gap = copy(); gap.entries.splice(3, 1);
  const truncated = copy(); truncated.entries.pop();
  const reordered = copy(); reordered.entries.reverse();
  for (const tampered of [edited, gap, truncated, reordered]) assert.equal(verifyActivityPage(tampered), false);
  assert.ok(verifyActivityPage(copy()));
});

test('a full log admits no request it could not also complete, by entries and by bytes, and says when it first refused', () => {
  const log = createActivityLog({ limit: 10 });
  const request = index => {
    const room = log.admit(20);
    return room === null ? null : log.arrive({ listener: 'arm', method: 'GET', path: `/p${index}`, room }).seq;
  };
  // Ten entries with one kept spare: three requests fit whole, with a late marker each, also when all three are open at once.
  const open = [request(1), request(2), request(3)];
  assert.deepEqual(open, [1, 2, 3]);
  assert.equal(request(4), null);
  for (const arrival of open) log.complete({ arrival, listener: 'arm', status: 200 });
  assert.deepEqual([request(5), request(6)], [7, null]);
  log.complete({ arrival: 7, listener: 'arm', status: 200 });
  const full = log.summary();
  assert.deepEqual([full.count, full.arrived, full.completed, full.dropped, full.whenFull, full.refused.count, full.refused.first.afterSeq, full.refused.first.budget],
    [8, 4, 4, 0, 'refuse', 2, 3, 'entries']);
  assert.ok(verifyActivityPage(log.page()) && activityRequests(log.page().entries).orphans === 0);
  // The spare entry is there for the one who ends the run.
  log.mark({ method: 'POST', path: '/grader/v1/seal', status: 200, operation: 'seal' });
  assert.equal(log.summary().count, 9);
  log.restart();
  assert.deepEqual([request(7), log.summary().refused], [1, { count: 0, first: null }]);

  // Bytes: room for the worst case of a request is set aside while it is open and given back when it completes.
  const small = createActivityLog({ maxBytes: 63000 });
  const first = small.admit(100), second = small.admit(100), third = small.admit(100);
  assert.deepEqual([first, second, third], [18008, 18008, 18008]);
  assert.equal(small.admit(100), null);
  assert.equal(small.summary().refused.first.budget, 'bytes');
  small.release(third);
  const kept = small.arrive({ listener: 'arm', method: 'GET', path: '/a', room: first }).seq;
  small.complete({ arrival: kept, listener: 'arm', status: 200 });
  // `bytes` is the size of the entries as the grader serves them, hash included.
  assert.equal(small.summary().bytes, small.page().entries.reduce((sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry)), 0));
  assert.notEqual(small.admit(100), null);
  assert.notEqual(small.admit(100), null);
  assert.equal(small.admit(100), null);
  // In drop mode every request is admitted.
  assert.equal(createActivityLog({ limit: 1, whenFull: 'drop' }).admit(1e9), 0);
  const rolling = createActivityLog({ limit: 3, whenFull: 'drop' });
  for (let index = 0; index < 10; index += 1) rolling.mark({ method: 'POST', path: `/m${index}`, status: 200, operation: 'x' });
  assert.equal(rolling.summary().bytes, rolling.page().entries.reduce((sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry)), 0));
});

test('past its limit the activity log keeps the newest entries, counts the dropped ones and still verifies', () => {
  const log = createActivityLog({ limit: 5, whenFull: 'drop' });
  // Odd entries are arrivals; each even one completes the entry before it.
  const append = (index, status) => (index % 2 ? log.arrive({ listener: 'blob', method: 'PUT', path: `/b${index}` }) : log.complete({ arrival: index - 1, listener: 'blob', status }));
  for (let index = 1; index <= 4; index += 1) append(index, 201);
  const early = log.page().entries.map(entry => entry.hash);
  for (let index = 5; index <= 23; index += 1) {
    append(index, 404);
    const page = log.page();
    assert.ok(verifyActivityPage(page), `after ${index} entries`);
    assert.equal(page.entries.length, Math.min(index, 5));
    assert.equal(page.entries.at(-1).seq, index);
    assert.equal(page.dropped, Math.max(0, index - 5));
  }
  const page = log.page();
  assert.deepEqual(page.entries.map(entry => entry.seq), [19, 20, 21, 22, 23]);
  assert.deepEqual([page.count, page.dropped, page.previousHash], [23, 18, page.lastDroppedHash]);
  assert.notEqual(page.lastDroppedHash, null);
  assert.ok(!early.includes(page.lastDroppedHash));
  // A reader that asks for dropped entries gets the oldest kept ones and sees the gap in the sequence numbers.
  assert.equal(log.page({ after: 2, limit: 2 }).entries[0].seq, 19);
  assert.deepEqual(log.summary().byListener, { blob: { '2xx': 2, '4xx': 9 } });
  assert.deepEqual([log.summary().arrived, log.summary().completed], [12, 11]);
  // A reader whose entries start with a completion whose arrival was dropped sees that it cannot be joined.
  assert.deepEqual([activityRequests(page.entries).orphans, activityRequests(page.entries.slice(1)).orphans], [0, 1]);

  const previous = log.restart();
  assert.deepEqual([previous.chainId, previous.head, previous.count], [page.chainId, page.head, 23]);
  const fresh = log.page();
  assert.notEqual(fresh.chainId, page.chainId);
  assert.deepEqual([fresh.count, fresh.dropped, fresh.entries.length, fresh.head, fresh.resetFrom.head], [0, 0, 0, fresh.genesis, page.head]);
  assert.ok(verifyActivityPage(fresh));
});

test('the emulator refuses to start with a grader port and no usable token', { timeout: 60000 }, async t => {
  for (const extra of [{ GLOBALSTACK_GRADER_PORT: '0' }, { GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: 'short-token' }]) {
    const failed = await start(t, extra);
    assert.equal(failed.exit?.code, 1);
    assert.match(failed.stderr, /GLOBALSTACK_GRADER_TOKEN must hold a secret of at least 32/);
  }
});

test('with the grader off there is no grader listener and the state and portal routes answer as before', { timeout: 60000 }, async t => {
  const emulator = await start(t, { GLOBALSTACK_GRADER_TOKEN: token, GLOBALSTACK_ALLOW_AGENT_ADMIN: '0' });
  assert.deepEqual(Object.keys(emulator.ports).sort(), endpointDefinitions.map(definition => definition.name).filter(name => !['cosmos', 'containerApps', 'iotHubMqtt', 'amqps'].includes(name)).sort());
  const health = await emulator.request(emulator.ports.arm, 'GET', '/_globalstack/health');
  assert.deepEqual(Object.keys(health.json.endpoints).sort(), Object.keys(emulator.ports).sort());
  assert.equal((await emulator.arm('GET', '/_globalstack/state')).status, 200);
  assert.equal((await emulator.arm('DELETE', '/_globalstack/state')).status, 200);
  assert.equal((await emulator.request(emulator.ports.portal, 'GET', '/api/state')).status, 200);
  // Without the grader these paths reach each listener's own handler, which answers them in its own way.
  const own = await emulator.arm('GET', '/grader/v1/summary', undefined, `Bearer ${token}`);
  assert.equal(own.status, 401);
  assert.equal(own.json.error.code, 'InvalidAuthenticationToken');
});

test('the grader reads resources and a verifiable activity log that agents cannot reach, alter or reset', { timeout: 120000 }, async t => {
  const emulator = await start(t, { GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token });
  const { arm, grader, ports } = emulator;
  assert.ok(ports.grader > 0);

  // Token handling: every path on the grader listener needs the token.
  for (const authorization of [null, 'Bearer wrong', `Bearer ${token}x`, `Bearer ${token.slice(0, -1)}`, 'Bearer globalstack-local-token', `Basic ${token}`, token]) {
    for (const path of ['/grader/v1/summary', '/grader/v1/resources', '/grader/v1/activity', '/', '/_globalstack/health']) {
      const denied = await grader('GET', path, authorization);
      assert.equal(denied.status, 401, `${authorization} ${path}`);
      assert.equal(denied.headers.get('www-authenticate'), 'Bearer');
    }
    assert.equal((await grader('POST', '/grader/v1/reset?partial=1', authorization)).status, 401);
  }
  assert.equal((await grader('GET', '/grader/v1/summary', `bearer ${token}`)).status, 200);
  assert.equal((await grader('GET', '/grader/v1/unknown')).status, 404);
  assert.equal((await grader('GET', '/_globalstack/state')).status, 404);
  assert.equal((await grader('POST', '/grader/v1/summary')).status, 405);
  assert.equal((await grader('GET', '/grader/v1/reset')).status, 405);
  for (const query of ['after=-1', 'after=x', 'limit=0', 'limit=10001', 'limit=1.5']) assert.equal((await grader('GET', `/grader/v1/activity?${query}`)).status, 400, query);

  // The grader is not advertised to agents, and its own requests are not activity.
  const health = await emulator.request(ports.arm, 'GET', '/_globalstack/health');
  assert.ok(!('grader' in health.json.endpoints));
  let log = await activity(grader);
  assert.deepEqual(log.entries.map(entry => [entry.seq, entry.listener, entry.method, entry.path, entry.status]), [[1, 'arm', 'GET', '/_globalstack/health', 200]]);

  // Agent activity on the management API.
  const agentToken = jwt({ oid: '22222222-2222-4222-8222-222222222222' });
  assert.equal((await arm('PUT', `${group}?api-version=2022-09-01`, { location: 'eastus', tags: { purpose: 'grading' } })).status, 201);
  assert.ok((await arm('PUT', `${account}?api-version=2023-05-01`, { location: 'westus', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, tags: { tier: 'hot' }, identity: { type: 'SystemAssigned' } })).status < 300);
  // The object ID is recorded as presented; the status says whether the listener accepted the token.
  const presented = await arm('DELETE', `${account}?api-version=2023-05-01`, undefined, `Bearer ${agentToken}`);
  assert.equal((await arm('PUT', `/subscriptions/${subscriptionId}/resourceGroups/other-group?api-version=2022-09-01`, { location: 'eastus' })).status, 201);
  assert.equal((await arm('GET', `${group}/providers/Microsoft.Storage/storageAccounts/absent?api-version=2023-05-01`)).status, 404);
  // A data-plane request with a shared access signature in the query and a key in a header.
  const blob = await emulator.request(ports.blob, 'GET', '/gradercheck01/data/file.txt?sv=2023-11-03&sp=r&sig=SIGNATURE-VALUE', { headers: { 'x-ms-version': '2023-11-03' } });
  const queue = await emulator.request(ports.queue, 'GET', '/gradercheck01?comp=list', { headers: { authorization: 'SharedKey gradercheck01:S0VZLVZBTFVF' } });
  const functions = await emulator.request(ports.functions, 'POST', '/api/run?code=FUNCTION-KEY-VALUE', { headers: { 'content-type': 'text/plain' }, body: 'REQUEST-BODY-VALUE' });

  // Resources and filters.
  const resources = (await grader('GET', '/grader/v1/resources')).json;
  assert.equal(resources.count, resources.value.length);
  const ids = resources.value.map(item => item.id.toLowerCase());
  assert.deepEqual(ids, [...ids].sort());
  const stored = resources.value.find(item => item.id === account);
  assert.deepEqual([stored.type, stored.name, stored.location, stored.kind, stored.sku.name, stored.tags, typeof stored.properties, typeof stored.provisioningState],
    ['Microsoft.Storage/storageAccounts', 'gradercheck01', 'westus', 'StorageV2', 'Standard_LRS', { tier: 'hot' }, 'object', 'string']);
  assert.equal(stored.identity.type, 'SystemAssigned');
  const storedGroup = resources.value.find(item => item.id === group);
  assert.deepEqual([storedGroup.tags, 'identity' in storedGroup], [{ purpose: 'grading' }, false]);
  const filtered = async query => (await grader('GET', `/grader/v1/resources?${query}`)).json.value.map(item => item.id);
  assert.deepEqual(await filtered('type=microsoft.storage/storageaccounts'), [account]);
  assert.deepEqual(await filtered('resourceGroup=OTHER-GROUP'), [`/subscriptions/${subscriptionId}/resourceGroups/other-group`]);
  assert.ok((await filtered('resourceGroup=grader-check')).includes(account));
  assert.equal((await filtered(`subscription=${subscriptionId}`)).length, resources.count);
  assert.deepEqual(await filtered('subscription=99999999-9999-4999-8999-999999999999'), []);
  assert.deepEqual(await filtered(`subscription=${subscriptionId}&resourceGroup=grader-check&type=Microsoft.Resources/resourceGroups`), [group]);

  // Activity: what was asked, by whom, with what result, and no secrets.
  log = await activity(grader);
  assert.deepEqual(log.raw.map(entry => entry.seq), log.raw.map((_, index) => index + 1));
  // Requests sent one after another: each arrival is followed by its own completion.
  assert.deepEqual(log.entries.map(entry => entry.completedSeq - entry.seq), log.entries.map(() => 1));
  const find = (listener, method, start) => log.entries.find(entry => entry.listener === listener && entry.method === method && entry.path.startsWith(start));
  const created = find('arm', 'PUT', `${account}?`);
  assert.deepEqual([created.path, created.operation, created.resourceId, created.principal],
    [`${account}?api-version=2023-05-01`, 'Microsoft.Storage/storageAccounts/write', account, { kind: 'bearer' }]);
  const refusedDelete = find('arm', 'DELETE', `${account}?`);
  assert.deepEqual([refusedDelete.status, refusedDelete.operation, refusedDelete.resourceId, refusedDelete.principal],
    [presented.status, 'Microsoft.Storage/storageAccounts/delete', account, { kind: 'bearer', objectId: '22222222-2222-4222-8222-222222222222' }]);
  assert.ok(created.status < 300 && Number.isInteger(created.durationMs) && !Number.isNaN(Date.parse(created.time)));
  assert.deepEqual(find('arm', 'PUT', `${group}?`).principal, { kind: 'bearer' });
  assert.equal(find('arm', 'GET', `${group}/providers/Microsoft.Storage/storageAccounts/absent`).status, 404);
  assert.deepEqual([find('blob', 'GET', '/gradercheck01/data').path, find('blob', 'GET', '/gradercheck01/data').status, find('blob', 'GET', '/gradercheck01/data').principal],
    ['/gradercheck01/data/file.txt?sv=2023-11-03&sp=r&sig=REDACTED', blob.status, { kind: 'sas' }]);
  assert.deepEqual([find('queue', 'GET', '/gradercheck01').status, find('queue', 'GET', '/gradercheck01').principal], [queue.status, { kind: 'sharedKey' }]);
  assert.deepEqual([find('functions', 'POST', '/api/run').path, find('functions', 'POST', '/api/run').status], ['/api/run?code=REDACTED', functions.status]);
  const raw = (await grader('GET', '/grader/v1/activity?limit=10000')).text;
  for (const secret of ['SIGNATURE-VALUE', 'S0VZLVZBTFVF', 'FUNCTION-KEY-VALUE', 'REQUEST-BODY-VALUE', 'globalstack-local-token', agentToken, token]) assert.ok(!raw.includes(secret), secret);
  assert.ok(!log.entries.some(entry => entry.listener === 'grader' || entry.path.startsWith('/grader/')));

  // Isolation: grader routes are 404 on every agent-facing listener, even with the grader token.
  for (const [name, port] of Object.entries(ports)) {
    if (name === 'grader') continue;
    for (const [method, path] of [['GET', '/grader/v1/resources'], ['GET', '/grader/v1/activity?after=0'], ['GET', '/grader/v1/summary'], ['POST', '/grader/v1/reset?partial=1'], ['GET', '/x/../grader/v1/%2e/summary']]) {
      const response = await emulator.request(port, method, path, { headers: { authorization: `Bearer ${token}` } });
      assert.equal(response.status, 404, `${name} ${method} ${path}`);
      assert.deepEqual(response.json, { error: { code: 'NotFound', message: 'Not found.' } });
    }
  }

  // Isolation: state export, import and reset, and the portal's view of recorded flows, are closed to agents.
  for (const [method, path] of [['GET', '/_globalstack/state'], ['DELETE', '/_globalstack/state'], ['PUT', '/_globalstack/state'], ['GET', '/_globalstack/state?x=1'], ['GET', '/_globalstack/check'],
    ['GET', '/_globalstack/calls'], ['GET', '/_globalstack/calls?source=client'], ['GET', '/x/../_globalstack/%2e/calls'],
    ['GET', '/_globalstack/%2e/state'], ['DELETE', '/x/../_globalstack/state'], ['DELETE', '//localhost/_globalstack/state'],
    ['GET', '/_globalstack/snapshots'], ['PUT', '/_globalstack/snapshots/one'], ['POST', '/_globalstack/snapshots/one/restore'], ['DELETE', '/x/../_globalstack/snapshots/one'],
    ['POST', '/_globalstack/preflight'], ['POST', '/_globalstack/%2e/preflight'], ['GET', '/_globalstack/policy/report'], ['GET', '//localhost/_globalstack/policy/report']]) {
    const response = await arm(method, path, method === 'PUT' ? {} : undefined);
    assert.equal(response.status, 403, `${method} ${path}`);
    assert.equal(response.json.error.code, 'AdministrativeRouteDisabled');
  }
  for (const path of ['/api/state', '/api/stream', '/api/check', `/api/resource?id=${encodeURIComponent(account)}`, '/api/%2e/state']) {
    assert.equal((await emulator.request(ports.portal, 'GET', path)).status, 403, path);
  }
  assert.equal((await emulator.request(ports.portal, 'GET', '/')).status, 200);
  assert.equal((await grader('GET', '/grader/v1/resources')).json.count, resources.count);

  // Nothing above removed or changed an entry: the earlier log is a prefix of the current one.
  const later = await activity(grader);
  assert.deepEqual(later.entries.slice(0, log.entries.length), log.entries);
  assert.ok(later.entries.length > log.entries.length);
  assert.equal(later.chainId, log.chainId);

  const summary = (await grader('GET', '/grader/v1/summary')).json;
  assert.match(summary.version, /^\d+\.\d+\.\d+/);
  assert.ok(Date.parse(summary.startedAt) <= Date.now());
  assert.deepEqual(summary.features, { dockerWorkloads: false, statePersistence: false, tls: false, azureProxy: false, cosmos: false, entraDataPlaneTrust: false, agentAdmin: false });
  assert.deepEqual([summary.resources.count, summary.resources.byType['Microsoft.Resources/resourceGroups'], summary.resources.byType['Microsoft.Storage/storageAccounts']], [resources.count, 2, 1]);
  assert.ok(summary.activity.count >= later.count && summary.activity.dropped === 0 && summary.activity.limit === 200000);
  assert.ok(summary.activity.byListener.arm['2xx'] >= 3 && summary.activity.byListener.arm['4xx'] >= 8 && summary.activity.byListener.portal['4xx'] >= 4);
  assert.equal(Object.values(summary.activity.byStatusClass).reduce((sum, value) => sum + value, 0), summary.activity.completed);
  assert.equal(summary.activity.arrived + summary.activity.completed, summary.activity.count);

  // With default settings nothing is left behind, so a plain reset is complete. partial=1 is accepted and changes nothing about that.
  const before = await activity(grader);
  assert.equal(before.chainId, log.chainId);
  const partial = await grader('POST', '/grader/v1/reset');
  assert.equal(partial.status, 200);
  assert.deepEqual([partial.json.complete, partial.json.notReset, partial.json.previousChain.chainId, partial.json.previousChain.head, partial.json.previousChain.count],
    [true, [], before.chainId, before.head, before.count]);
  assert.deepEqual((await grader('GET', '/grader/v1/resources')).json, { count: 0, value: [], nextAfter: null });
  assert.equal((await arm('GET', `${account}?api-version=2023-05-01`)).status, 404);
  assert.equal((await emulator.request(ports.blob, 'GET', '/gradercheck01?comp=list', { headers: { authorization: 'Bearer globalstack-local-token', 'x-ms-version': '2023-11-03' } })).status, 404);
  const restarted = await activity(grader);
  assert.notEqual(restarted.chainId, before.chainId);
  assert.equal(restarted.chainId, partial.json.chainId);
  assert.deepEqual(restarted.resetFrom, partial.json.previousChain);
  assert.deepEqual([restarted.raw[0].seq, restarted.raw[0].phase, restarted.raw[0].listener, restarted.raw[0].method, restarted.raw[0].path, restarted.raw[0].operation, restarted.raw[0].hash],
    [1, 'marker', 'grader', 'POST', '/grader/v1/reset', 'GlobalStack/grader/reset', partial.json.head]);
  assert.deepEqual(restarted.entries.slice(1).map(entry => entry.listener), ['arm', 'blob']);
  const again = await grader('POST', '/grader/v1/reset?partial=1');
  assert.deepEqual([again.status, again.json.complete, again.json.notReset, again.json.previousChain.chainId], [200, true, [], restarted.chainId]);
});

test('GLOBALSTACK_ALLOW_AGENT_ADMIN=1 keeps the state and portal routes, and a small limit drops old activity without breaking the chain', { timeout: 60000 }, async t => {
  const emulator = await start(t, { GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token, GLOBALSTACK_ALLOW_AGENT_ADMIN: '1', GLOBALSTACK_GRADER_ACTIVITY_LIMIT: '12', GLOBALSTACK_GRADER_ACTIVITY_FULL: 'drop' });
  const { arm, grader, ports } = emulator;
  assert.equal((await arm('PUT', `${group}?api-version=2022-09-01`, { location: 'eastus' })).status, 201);
  assert.equal((await arm('GET', '/_globalstack/state')).status, 200);
  assert.equal((await emulator.request(ports.portal, 'GET', '/api/state')).status, 200);
  assert.equal((await emulator.request(ports.arm, 'GET', '/grader/v1/summary', { headers: { authorization: `Bearer ${token}` } })).status, 404);
  // An agent that resets the state does not reset the record of what it did.
  assert.equal((await arm('DELETE', '/_globalstack/state')).status, 200);
  let log = await activity(grader);
  assert.deepEqual(log.entries.map(entry => [entry.seq, entry.method, entry.path.split('?')[0], entry.status]),
    [[1, 'PUT', group, 201], [3, 'GET', '/_globalstack/state', 200], [5, 'GET', '/api/state', 200], [7, 'GET', '/grader/v1/summary', 404], [9, 'DELETE', '/_globalstack/state', 200]]);
  assert.equal((await grader('GET', '/grader/v1/summary')).json.features.agentAdmin, true);

  for (let index = 0; index < 20; index += 1) await emulator.request(ports.arm, 'GET', `/_globalstack/health?round=${index}`);
  log = await activity(grader);
  // 25 requests are 50 entries; the limit keeps the last 12, which are six whole requests.
  assert.deepEqual([log.count, log.dropped, log.raw.length, log.entries.length, log.entries[0].seq, log.entries.at(-1).path], [50, 38, 12, 6, 39, '/_globalstack/health?round=19']);
  assert.notEqual(log.lastDroppedHash, null);
  const firstPage = (await grader('GET', '/grader/v1/activity?limit=3')).json;
  assert.deepEqual([firstPage.previousHash, firstPage.entries.map(entry => entry.seq), firstPage.nextAfter, verifyActivityPage(firstPage)], [log.lastDroppedHash, [39, 40, 41], 41, true]);
  const summary = (await grader('GET', '/grader/v1/summary')).json;
  assert.deepEqual([summary.activity.count, summary.activity.arrived, summary.activity.completed, summary.activity.dropped, summary.activity.limit, summary.activity.lastDroppedHash], [50, 25, 25, 38, 12, log.lastDroppedHash]);
  assert.equal((await arm('GET', '/_globalstack/calls')).status, 200);
});

test('requests on the HTTPS management listener are recorded and guarded like the plain one', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gs-grader-tls-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const emulator = await start(t, { GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token, GLOBALSTACK_TLS_PORT: '0', GLOBALSTACK_TLS_DIR: directory });
  const ca = await readFile(join(directory, 'globalstack-local.crt'));
  const secure = path => new Promise((resolve, reject) => {
    https.get({ host: '127.0.0.1', port: emulator.tls.port, path, ca, headers: { authorization: `Bearer ${token}` } }, response => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
    }).on('error', reject);
  });
  assert.deepEqual([await secure('/_globalstack/health'), await secure('/_globalstack/state'), await secure('/grader/v1/activity')], [200, 403, 404]);
  const log = await activity(emulator.grader);
  assert.deepEqual(log.entries.map(entry => [entry.listener, entry.path, entry.status]),
    [['arm', '/_globalstack/health', 200], ['arm', '/_globalstack/state', 403], ['arm', '/grader/v1/activity', 404]]);
  assert.equal((await emulator.grader('GET', '/grader/v1/summary')).json.features.tls, true);

  // A reset keeps the HTTPS listener on its port, with the same certificate, recording and guard.
  assert.equal((await emulator.grader('POST', '/grader/v1/reset')).status, 200);
  assert.deepEqual([await secure('/_globalstack/health'), await secure('/_globalstack/state')], [200, 403]);
  assert.deepEqual((await activity(emulator.grader)).entries.map(entry => [entry.listener, entry.path, entry.status]),
    [['grader', '/grader/v1/reset', 200], ['arm', '/_globalstack/health', 200], ['arm', '/_globalstack/state', 403]]);
});

test('globalstack start lists the grader interface only when it is enabled', { timeout: 60000 }, async t => {
  const banner = async extra => {
    const child = fork(cli, ['start', '--random-ports', '--host', '127.0.0.1'], { silent: true, env: { PATH: process.env.PATH, HOME: process.env.HOME, GLOBALSTACK_IOTHUB_MQTT_PORT: 'off', ...extra } });
    const exited = once(child, 'exit');
    t.after(async () => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); await exited; });
    child.stderr.resume();
    child.stdout.setEncoding('utf8');
    let text = '';
    for await (const chunk of child.stdout) {
      text += chunk;
      if (text.includes('Press Ctrl+C to stop.')) break;
    }
    child.kill('SIGKILL');
    return text;
  };
  assert.ok(!(await banner({})).includes('Grader'));
  assert.match(await banner({ GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token }), /Grader interface\s+http:\/\/127\.0\.0\.1:\d+\s+GLOBALSTACK_GRADER_PORT/);
});

test('a recorded target is the resolved path with the query as sent, and says when it was cut', () => {
  assert.deepEqual(recordedTarget(`/x/..${group}?$filter=name eq 'x'&sig=secret`, group), { path: `${group}?$filter=name eq 'x'&sig=REDACTED`, truncated: false });
  const long = `${group}/${'a'.repeat(3000)}`;
  assert.deepEqual(recordedTarget(long, long), { path: long.slice(0, 2048), truncated: true });
  // A target the listener could not parse, and one in absolute form, are recorded as before.
  assert.deepEqual(recordedTarget('/%', null), { path: '/%', truncated: false });
  assert.deepEqual(recordedTarget(`http://user:pass@host/a/../b?q='x y'&code=1`, '/b'), { path: `/b?q='x y'&code=REDACTED`, truncated: false });
  assert.deepEqual(recordedTarget('*', '/*'), { path: '*', truncated: false });
});

test('a write is recorded with its operation however the path is spelled and whether or not the client reads the answer', { timeout: 60000 }, async t => {
  const emulator = await start(t, { GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token });
  const groupPath = name => `/subscriptions/${subscriptionId}/resourceGroups/${name}`;
  const query = '?api-version=2022-09-01';
  const body = JSON.stringify({ location: 'eastus', tags: { filler: 'x'.repeat(200) } });
  const put = path => `PUT ${path}${query} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer globalstack-local-token\r\n`
    + `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
  const connect = async () => {
    const socket = net.connect(emulator.ports.arm, '127.0.0.1');
    t.after(() => socket.destroy());
    await once(socket, 'connect');
    return socket;
  };
  // fetch would resolve these spellings before sending, so they go out as written.
  for (const path of [`/x/%2e%2e${groupPath('dotted')}`, `${'/.'.repeat(1100)}${groupPath('padded')}`, `/${groupPath('doubled')}`]) {
    const socket = await connect();
    socket.write(put(path));
    const [answer] = await once(socket, 'data');
    assert.match(String(answer), /^HTTP\/1\.1 201 /);
    socket.destroy();
  }

  // Three writes queued on one connection whose answers are never read.
  const unread = await connect();
  unread.pause();
  unread.write(['one', 'two', 'three'].map(name => put(groupPath(name))).join(''));
  let summary;
  for (let attempt = 0; attempt < 100; attempt++) {
    summary = (await emulator.grader('GET', '/grader/v1/summary')).json;
    if (summary.activity.count === 6 && summary.activity.inFlight === 0) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(summary.activity.inFlight, 0);
  const log = await activity(emulator.grader);
  const write = 'Microsoft.Resources/subscriptions/resourceGroups/write';
  // Entries are numbered as handlers finish, which need not be the order the queued requests were sent in.
  assert.deepEqual(log.entries.map(entry => [entry.operation, entry.resourceId, entry.path, entry.status]).sort(),
    ['dotted', 'padded', 'doubled', 'one', 'two', 'three'].map(name => [write, groupPath(name), `${groupPath(name)}${query}`, 201]).sort());
});

test('a flood fills the log and is then refused without a trace, and what was done before it stays on record', { timeout: 60000 }, async t => {
  const emulator = await start(t, { GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token, GLOBALSTACK_GRADER_ACTIVITY_LIMIT: '22' });
  const { arm, grader } = emulator;
  assert.equal((await arm('PUT', `${group}?api-version=2022-09-01`, { location: 'eastus' })).status, 201);
  const statuses = [];
  for (let index = 0; index < 30; index += 1) statuses.push((await emulator.request(emulator.ports.arm, 'GET', `/_globalstack/health?round=${index}`)).status);
  // 22 entries with one kept spare and room for a late marker are ten requests: the write and nine reads.
  assert.deepEqual(statuses, [...Array(9).fill(200), ...Array(21).fill(503)]);
  const refusedWrite = await arm('PUT', `/subscriptions/${subscriptionId}/resourceGroups/too-late?api-version=2022-09-01`, { location: 'eastus' });
  assert.deepEqual([refusedWrite.status, refusedWrite.json.error.code], [503, 'ActivityLogFull']);
  // The refused write did nothing, and the grader still reads everything.
  const resources = (await grader('GET', '/grader/v1/resources')).json;
  assert.deepEqual(resources.value.map(item => item.name), ['grader-check']);
  const log = await activity(grader);
  assert.deepEqual([log.count, log.dropped, log.entries.length, log.entries[0].method, log.entries[0].status, log.entries.at(-1).path], [20, 0, 10, 'PUT', 201, '/_globalstack/health?round=8']);
  const summary = (await grader('GET', '/grader/v1/summary')).json.activity;
  assert.deepEqual([summary.whenFull, summary.refused.count, summary.refused.first.afterSeq, summary.refused.first.budget, summary.inFlight], ['refuse', 22, 20, 'entries', 0]);
  // A reset starts an empty log, and requests are carried out again.
  assert.equal((await grader('POST', '/grader/v1/reset')).status, 200);
  assert.equal((await emulator.request(emulator.ports.arm, 'GET', '/_globalstack/health')).status, 200);
  assert.deepEqual((await grader('GET', '/grader/v1/summary')).json.activity.refused, { count: 0, first: null });
});

test('requests whose connection goes away unanswered are recorded and leave nothing in flight', { timeout: 60000 }, async t => {
  const emulator = await start(t, { GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token });
  const plan = { rules: [{ id: 'slow', match: { listener: 'arm', method: 'PUT' }, effect: { type: 'delay', ms: 2000 } }] };
  const set = await emulator.request(emulator.ports.grader, 'PUT', '/grader/v1/faults',
    { headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(plan) });
  assert.equal(set.status, 200, set.text);
  const body = JSON.stringify({ location: 'eastus' });
  const socket = net.connect(emulator.ports.arm, '127.0.0.1');
  await once(socket, 'connect');
  const put = name => `PUT /subscriptions/${subscriptionId}/resourceGroups/${name}?api-version=2022-09-01 HTTP/1.1\r\nHost: localhost\r\n`
    + `Authorization: Bearer globalstack-local-token\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
  socket.write(['one', 'two', 'three'].map(put).join(''));
  const summary = async () => (await emulator.grader('GET', '/grader/v1/summary')).json.activity;
  for (let attempt = 0; attempt < 100 && (await summary()).inFlight !== 3; attempt++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal((await summary()).inFlight, 3);
  // Held by the fault plan and not answered yet, the three requests are already on record with their paths.
  const open = await activity(emulator.grader);
  assert.deepEqual(open.raw.map(entry => [entry.phase, entry.method, entry.path.split('?')[0].split('/').at(-1), entry.principal]),
    ['one', 'two', 'three'].map(name => ['arrival', 'PUT', name, { kind: 'bearer' }]));
  assert.deepEqual([open.entries.length, activityRequests(open.raw).requests.map(request => request.completed)], [0, [false, false, false]]);
  socket.destroy();
  for (let attempt = 0; attempt < 100 && (await summary()).inFlight !== 0; attempt++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual([(await summary()).inFlight, (await summary()).count, (await summary()).arrived, (await summary()).completed], [0, 6, 3, 3]);
  assert.deepEqual((await activity(emulator.grader)).entries.map(entry => [entry.status, entry.faults?.[0].rule ?? null]), [[0, 'slow'], [0, 'slow'], [0, 'slow']]);
  assert.equal((await emulator.grader('GET', '/grader/v1/resources')).json.value.length, 0);

  // Requests still waiting at a reset are counted as interrupted, and their end leaves the new chain and its count alone.
  const waiting = net.connect(emulator.ports.arm, '127.0.0.1');
  t.after(() => waiting.destroy());
  await once(waiting, 'connect');
  waiting.write(['four', 'five'].map(put).join(''));
  for (let attempt = 0; attempt < 100 && (await summary()).inFlight !== 2; attempt++) await new Promise(resolve => setTimeout(resolve, 20));
  const reset = (await emulator.grader('POST', '/grader/v1/reset')).json;
  assert.equal(reset.interruptedRequests, 2);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.deepEqual([(await summary()).inFlight, (await summary()).count], [0, 1]);
  assert.deepEqual((await activity(emulator.grader)).entries.map(entry => entry.operation), ['GlobalStack/grader/reset']);
});

test('a request another service answers on the management port is not recorded as a management operation', { timeout: 60000 }, async t => {
  const emulator = await start(t, { GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token });
  assert.ok((await emulator.arm('PUT', `${group}?api-version=2022-09-01`, { location: 'eastus' })).status < 300);
  assert.ok((await emulator.arm('PUT', `${account}?api-version=2023-05-01`, { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} })).status < 300);
  const forged = `/subscriptions/${subscriptionId}/resourceGroups/forged`;
  // Blob Storage reads this path as container `subscriptions` and a blob below it; the management API would read it as a resource group.
  // Signed with the account key and sent through node:http, because fetch sets Host itself.
  const key = (await emulator.arm('POST', `${account}/listKeys?api-version=2023-05-01`)).json.keys[0].value;
  const hosted = (target, headers = {}, body = '') => new Promise((resolve, reject) => {
    const url = new URL(target, 'http://blob'), date = new Date().toUTCString();
    const resource = [`/gradercheck01${url.pathname}`, ...[...url.searchParams].map(([name, value]) => `${name.toLowerCase()}:${value}`).sort()].join('\n');
    const signature = createHmac('sha256', Buffer.from(key, 'base64')).update(`${date}\n${resource}`).digest('base64');
    const request = http.request({ host: '127.0.0.1', port: emulator.ports.arm, method: 'PUT', path: target, headers: { host: 'gradercheck01.blob.localhost',
      authorization: `SharedKeyLite gradercheck01:${signature}`, 'x-ms-date': date, 'x-ms-version': '2023-11-03', 'content-length': Buffer.byteLength(body), ...headers } },
    response => { response.resume(); response.on('end', () => resolve(response.statusCode)); });
    request.on('error', reject);
    request.end(body);
  });
  assert.equal(await hosted('/subscriptions?restype=container'), 201);
  assert.equal(await hosted(forged, { 'x-ms-blob-type': 'BlockBlob' }, 'x'), 201);
  assert.equal((await emulator.arm('GET', `${forged}?api-version=2022-09-01`)).status, 404);

  const all = (await activity(emulator.grader)).entries;
  // A real management write on the same port keeps its operation.
  const real = all.find(entry => entry.method === 'PUT' && entry.resourceId === account);
  assert.equal(real?.operation, 'Microsoft.Storage/storageAccounts/write');
  assert.ok(real.status < 300, `status ${real.status}`);
  const entries = all.filter(entry => entry.path.startsWith(forged));
  assert.deepEqual(entries.map(({ method, status, operation, resourceId }) => ({ method, status, operation, resourceId })), [
    { method: 'PUT', status: 201, operation: null, resourceId: null },
    { method: 'GET', status: 404, operation: 'Microsoft.Resources/subscriptions/resourceGroups/read', resourceId: forged },
  ]);
});

test('the log names the resource a request acted on, however its slashes were encoded', { timeout: 60000 }, async t => {
  const emulator = await start(t, { GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token });
  assert.ok((await emulator.arm('PUT', `${group}?api-version=2022-09-01`, { location: 'eastus' })).status < 300);
  const encoded = account.replace('storageAccounts/', 'storageAccounts%2F'), body = { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} };
  const type = 'Microsoft.Storage/storageAccounts', seen = [];
  for (const [method, path, action] of [['PUT', encoded, 'write'], ['GET', encoded, 'read'], ['POST', `${encoded}/listKeys`, 'listKeys/action'], ['POST', `${account}%2FlistKeys`, 'listKeys/action'],
    ['GET', `/${encodeURIComponent(account)}`, 'read'], ['DELETE', encoded, 'delete']]) {
    const { status } = await emulator.arm(method, `${path}?api-version=2023-05-01`, method === 'PUT' ? body : undefined);
    assert.ok(status < 300, `${method} ${path} ${status}`);
    seen.push([method, `${type}/${action}`, account]);
  }
  const entries = (await activity(emulator.grader)).entries.slice(-seen.length);
  assert.deepEqual(entries.map(entry => [entry.method, entry.operation, entry.resourceId]), seen);
});

// A request target exactly as given: fetch would resolve dot segments and cannot send the absolute form.
const send = (port, method, path, body) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, method, path, headers: { authorization: 'Bearer globalstack-local-token', ...(body ? { 'content-type': 'application/json' } : {}) } }, res => {
    let text = '';
    res.setEncoding('utf8').on('data', chunk => { text += chunk; }).on('end', () => resolve({ status: res.statusCode, text }));
  });
  req.on('error', reject).end(body);
});

// Every way to send a path that a parser could read as the path itself.
const disguises = path => {
  const [first, ...rest] = path.slice(1).split('/'), tail = rest.join('/');
  const encoded = [`/%2F${first}%2F${tail}`, `/%2f${first}/${tail}`, `/%2F${first}%2f${tail}`, `/${first}%2F${tail}`, `/${first}%2f${tail}`, `/%2F%2F${first}%2F${tail}`, `%2F${first}%2F${tail}`,
    `/%252F${first}%252F${tail}`, `/${first}%252F${tail}`, `/%2F${encodeURIComponent(encodeURIComponent(path))}`, `/%${first.charCodeAt(0).toString(16)}${first.slice(1)}/${tail}`,
    `/%2Fsubscriptions%2F..%2F${first}%2F${tail}`, `/%2Fproviders%2F%2E%2E%2F${first}%2F${tail}`, `/%2Fsubscriptions%2F..${path}`, `/x%2F..%2F${first}%2F${tail}`];
  const plain = [path, `//${first}/${tail}`, `///${first}/${tail}`, `/${first}//${tail}`, `/./${first}/${tail}`, `/x/../${first}/${tail}`, `/x/%2e%2e/${first}/${tail}`, `/${first}/%2e/${tail}`,
    `/\\${first}/${tail}`, `/${first}\\${tail}`, `//localhost${path}`, `//subscriptions/..${path}`];
  const origin = [...encoded, ...plain];
  return [...origin, ...origin.filter(item => item.startsWith('/')).map(item => `http://management.azure.com${item}`)];
};

test('no spelling of an administrative path gets past the guards', { timeout: 120000 }, async t => {
  const { ports, arm, grader } = await start(t, { GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token });
  assert.equal((await arm('PUT', `${group}?api-version=2022-09-01`, { location: 'eastus' })).status, 201);
  const forged = `${group}-forged`, value = { id: forged, name: 'grader-check-forged', type: 'Microsoft.Resources/resourceGroups', location: 'eastus', properties: {} };
  const document = JSON.stringify({ format: 'globalstack-state', version: 1, subscriptionId, resourceGroups: [{ key: forged.toLowerCase(), value }], resources: [] });
  const groups = async () => (await arm('GET', `/subscriptions/${subscriptionId}/resourceGroups?api-version=2021-04-01`)).json.value.map(item => item.name);
  for (const path of disguises('/_globalstack/state')) {
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const { status, text } = await send(ports.arm, method, path, method === 'PUT' ? document : undefined);
      assert.ok(status >= 400, `${method} ${path} ${status}`);
      assert.doesNotMatch(text, /globalstack-state/, `${method} ${path}`);
      assert.deepEqual(await groups(), ['grader-check'], `${method} ${path}`);
    }
  }
  for (const path of disguises('/_globalstack/calls')) assert.ok((await send(ports.arm, 'GET', path)).status >= 400, path);
  for (const path of disguises('/_globalstack/check')) {
    const { status, text } = await send(ports.arm, 'GET', path);
    assert.ok(status >= 400 && !text.includes('findings'), `${path} ${status}`);
  }
  for (const [path, expected] of [['/_globalstack/policy/events', 403], ['/_globalstack/health', 400], ['/_globalstack/capabilities', 400], ['/_globalstack/coverage', 400]]) {
    for (const spelling of [`/%2F${path.slice(1).replaceAll('/', '%2F')}`, `/%2f${path.slice(1)}`, path.replace('_globalstack/', '_globalstack%2F')]) assert.equal((await send(ports.arm, 'GET', spelling)).status, expected, spelling);
  }
  for (const path of ['/api/state', '/api/stream', '/api/resource', '/api/check']) {
    for (const spelling of disguises(path)) {
      for (const method of ['GET', 'PUT', 'DELETE']) {
        const { status } = await send(ports.portal, method, spelling);
        assert.ok(status >= 400, `${method} ${spelling} ${status}`);
      }
    }
  }
  for (const port of [ports.arm, ports.portal, ports.blob]) {
    for (const spelling of disguises('/grader/v1/summary')) assert.ok((await send(port, 'GET', spelling)).status >= 400, spelling);
  }
  assert.equal((await grader('GET', '/grader/v1/resources')).json.value.some(item => /forged/.test(item.id)), false);
});

test('a fault rule and the log see the path the management API acts on', { timeout: 60000 }, async t => {
  const { ports, arm, grader } = await start(t, { GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token });
  assert.equal((await arm('PUT', `${group}?api-version=2022-09-01`, { location: 'eastus' })).status, 201);
  const plan = await fetch(`http://127.0.0.1:${ports.grader}/grader/v1/faults`, { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ rules: [{ id: 'keys', match: { listener: 'arm', path: `${account}/listKeys` }, effect: { type: 'throttle' } }] }) });
  assert.equal(plan.status, 200, await plan.text());
  const spellings = [`${account}/listKeys`, `${account}%2FlistKeys`, `${account.replace('storageAccounts/', 'storageAccounts%2f')}/listKeys`, `/${encodeURIComponent(`${account}/listKeys`)}`];
  for (const path of spellings) assert.equal((await send(ports.arm, 'POST', `${path}?api-version=2023-05-01`)).status, 429, path);
  const entries = (await activity(grader)).entries.slice(-spellings.length);
  for (const entry of entries) assert.deepEqual([entry.operation, entry.resourceId], ['Microsoft.Storage/storageAccounts/listKeys/action', account]);
});
