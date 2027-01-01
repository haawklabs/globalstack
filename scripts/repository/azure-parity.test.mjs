import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  ParityRunError, buildRequest, compareOutcome, createMasker, loadFixtures, maskMessage, runParity, selectForReplay,
} from '../conformance/check-azure-parity.mjs';

const subscriptionId = '33333333-3333-4333-8333-333333333333';
const tenantId = '44444444-4444-4444-8444-444444444444';
const resourceGroup = 'rg-parity-under-test';
const token = 'test-token-0123456789-abcdefghij';
const env = {
  GLOBALSTACK_REAL_AZURE_CONFORMANCE: '1',
  AZURE_SUBSCRIPTION_ID: subscriptionId,
  AZURE_TENANT_ID: tenantId,
  GLOBALSTACK_AZURE_SHARED_RESOURCE_GROUP: resourceGroup,
};

function fixture(overrides = {}) {
  const { request = {}, response = {}, ...rest } = overrides;
  return {
    id: 'cap-a.widgets.createOrUpdate.invalid-location',
    capabilityId: 'cap-a',
    resourceType: 'Microsoft.Example/widgets',
    varianceId: 'invalid-location',
    location: 'westus2',
    request: {
      method: 'PUT',
      path: '/subscriptions/<subscription-id>/resourceGroups/rg-gs-conf-0000000001/providers/Microsoft.Example/widgets/widget-1?api-version=2024-01-01',
      body: { location: 'globalstack-invalid-location', properties: {} },
      ...request,
    },
    response: {
      status: 400,
      body: { error: { code: 'InvalidResourceLocation', message: "Group 'rg-gs-conf-0000000001' in <subscription-id> rejected the location." } },
      ...response,
    },
    cleanup: { resourceGroupName: 'rg-gs-conf-0000000001' },
    ...rest,
  };
}

const notFound = (id, capabilityId = 'cap-a') => fixture({
  id,
  capabilityId,
  varianceId: 'not-found',
  request: { method: 'GET', body: null, path: `/subscriptions/<subscription-id>/resourceGroups/rg-gs-conf-0000000001/providers/Microsoft.Example/${capabilityId === 'cap-a' ? 'widgets' : 'gadgets'}/absent?api-version=2024-01-01` },
  response: { status: 404, body: { error: { code: 'ResourceNotFound', message: 'Not found.' } } },
});

function fakeAzure(answer) {
  const calls = [];
  const send = async request => {
    calls.push(request);
    if (/\/resourcegroups\/[^/]+\?api-version=2021-04-01$/.test(request.url)) return { status: 200, headers: {}, text: '{}' };
    return answer(request, calls);
  };
  return { calls, send };
}

const errorAnswer = (status, code, message) => ({ status, headers: {}, text: JSON.stringify({ error: { code, message } }) });
const quiet = { sleep: async () => {}, getToken: async () => token };

test('selection never picks a request that creates or changes a resource', async () => {
  const fixtures = await loadFixtures();
  assert.ok(fixtures.length >= 900);
  const selected = fixtures.filter(item => selectForReplay(item).selected);
  assert.ok(selected.length > 100);
  for (const item of selected) {
    const { status } = item.response;
    const write = ['PUT', 'PATCH', 'POST'].includes(item.request.method);
    assert.ok(!write || (status >= 400 && status < 500), `${item.id} is a write Azure accepted`);
    assert.ok(!write || !['valid-minimal', 'null-properties'].includes(item.varianceId), `${item.id} sends an acceptable body`);
    assert.notEqual(item.globalstack?.validationDepth, 'capture-infrastructure-gap', item.id);
    assert.ok((status >= 400 && status < 500) || item.request.method !== 'PUT', item.id);
  }
});

test('selection rules, one by one', () => {
  assert.equal(selectForReplay(fixture()).selected, true);
  for (const method of ['PUT', 'PATCH', 'POST']) {
    for (const status of [200, 201, 202, 204]) {
      assert.match(selectForReplay(fixture({ request: { method }, response: { status, body: {} } })).reason, /did not reject/);
    }
  }
  assert.match(selectForReplay(fixture({ varianceId: 'valid-minimal' })).reason, /not defective/);
  assert.match(selectForReplay(fixture({ globalstack: { validationDepth: 'capture-infrastructure-gap' } })).reason, /capture-infrastructure-gap/);
  assert.match(selectForReplay(fixture({ response: { status: 404, body: { error: { code: 'SubscriptionNotFound', message: 'x' } } } })).reason, /capture-infrastructure-gap/);
  assert.match(selectForReplay(fixture({ response: { status: 409, body: { error: { code: 'MissingSubscriptionRegistration', message: 'x' } } } })).reason, /readiness/);
  assert.match(selectForReplay(fixture({ request: { body: { properties: { adminPassword: '<redacted>' } } } })).reason, /cannot be rebuilt/);
  assert.match(selectForReplay(fixture({ request: { body: { id: '{virtualNetworksName}' } } })).reason, /cannot be rebuilt/);
  assert.match(selectForReplay(fixture({ request: { path: '/subscriptions/<subscription-id>/providers/Microsoft.Example/widgets/w?api-version=1' } })).reason, /resource group/);
  const child = '/subscriptions/<subscription-id>/resourceGroups/rg-a/providers/Microsoft.Example/widgets/w/parts/p?api-version=1';
  assert.match(selectForReplay(fixture({ request: { path: child } })).reason, /parent/);
  assert.equal(selectForReplay(fixture({ request: { path: child }, response: { status: 404, body: { error: { code: 'ParentResourceNotFound', message: 'x' } } } })).selected, true);
  assert.equal(selectForReplay(notFound('x')).selected, true);
  assert.equal(selectForReplay(fixture({ request: { method: 'GET', body: null }, response: { status: 200, body: { value: [] } } })).selected, true);
  assert.match(selectForReplay(fixture({ request: { method: 'GET', body: null }, response: { status: 200, body: { value: [{ name: 'w' }] } } })).reason, /existed/);
  assert.equal(selectForReplay(fixture({ request: { method: 'DELETE', body: null }, response: { status: 204, body: null } })).selected, true);
  assert.match(selectForReplay(fixture({ request: { method: 'DELETE', body: null }, response: { status: 202, body: null } })).reason, /existed/);
});

test('recorded placeholders are replaced by the live subscription and resource group', () => {
  const request = buildRequest(fixture({ request: { body: { location: '{location}', ref: '/subscriptions/<subscription-id>/resourceGroups/rg-gs-conf-0000000001/x', tenant: '{tenantId}' } } }),
    { subscriptionId, tenantId, resourceGroup });
  assert.equal(request.path, `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.Example/widgets/widget-1?api-version=2024-01-01`);
  assert.deepEqual(request.body, { location: 'westus2', ref: `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/x`, tenant: tenantId });
});

test('masking hides registered values and every GUID, and fails closed', () => {
  const masker = createMasker();
  masker.add(subscriptionId, '<subscription-id>');
  masker.add(resourceGroup, '<resource-group>');
  const masked = masker.mask(`sub ${subscriptionId.toUpperCase()} group ${resourceGroup} object aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee`);
  assert.equal(masked, 'sub <subscription-id> group <resource-group> object <guid>');
  assert.throws(() => masker.add('', '<tenant-id>'), ParityRunError);
  const leaky = createMasker();
  leaky.add('group', '<resource-group>');
  assert.throws(() => leaky.mask('the group'), /Masking could not be applied/);
});

test('comparison uses status, error code and masked message text', () => {
  const recorded = { status: 400, code: 'Bad', message: maskMessage("Group 'rg-old' in <subscription-id> at 2026-05-25T13:31:23.422Z", ['rg-old']) };
  const same = { status: 400, code: 'Bad', message: maskMessage(`Group '${resourceGroup}' in ${subscriptionId}  at 2026-12-03T04:23:00Z`, [resourceGroup]) };
  assert.deepEqual(compareOutcome(recorded, same), { sameStatusAndCode: true, sameMessage: true });
  assert.deepEqual(compareOutcome(recorded, { ...same, message: 'Other text' }), { sameStatusAndCode: true, sameMessage: false });
  assert.deepEqual(compareOutcome(recorded, { ...same, code: 'Worse' }), { sameStatusAndCode: false, sameMessage: false });
  assert.deepEqual(compareOutcome(recorded, { ...same, status: 409 }), { sameStatusAndCode: false, sameMessage: false });
});

test('a run reports same, changed and skipped per capability without leaking identifiers', async () => {
  const fixtures = [
    fixture(),
    notFound('cap-a.widgets.get.not-found'),
    notFound('cap-b.gadgets.get.not-found', 'cap-b'),
    fixture({ id: 'cap-b.gadgets.createOrUpdate.valid-minimal', capabilityId: 'cap-b', varianceId: 'valid-minimal', response: { status: 201, body: {} } }),
  ];
  const azure = fakeAzure(request => {
    if (request.method === 'PUT') return errorAnswer(400, 'InvalidResourceLocation', `Group '${resourceGroup}' in ${subscriptionId} rejected the location.`);
    if (request.url.includes('gadgets')) return errorAnswer(404, 'ResourceNotFound', 'Not found.');
    return errorAnswer(404, 'ResourceGroupNotFound', `Tenant ${tenantId} object aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee`);
  });
  const logs = [];
  const { report, markdown } = await runParity({ fixtures, env, send: azure.send, ...quiet, log: line => logs.push(line) });
  assert.deepEqual(report.total, { sent: 3, sameStatusAndCode: 2, sameMessage: 2, changed: 1, skipped: 1 });
  assert.deepEqual(report.capabilities['cap-a'], { sent: 2, sameStatusAndCode: 1, sameMessage: 1, changed: 1, skipped: 0 });
  assert.deepEqual(report.capabilities['cap-b'], { sent: 1, sameStatusAndCode: 1, sameMessage: 1, changed: 0, skipped: 1 });
  assert.deepEqual(report.changed, [{ id: 'cap-a.widgets.get.not-found', capabilityId: 'cap-a',
    recorded: { status: 404, code: 'ResourceNotFound' }, observed: { status: 404, code: 'ResourceGroupNotFound' } }]);
  assert.match(report.skipped[0].reason, /did not reject/);
  assert.ok(azure.calls.every(call => call.url.startsWith(`https://management.azure.com/subscriptions/${subscriptionId}/`)));
  assert.ok(azure.calls.every(call => call.headers.authorization === `Bearer ${token}`));
  assert.ok(!azure.calls.some(call => call.url.includes('valid-minimal') || (call.method === 'PUT' && call.url.includes('gadgets'))));
  const output = `${JSON.stringify(report)}\n${markdown}\n${logs.join('\n')}`;
  for (const secret of [subscriptionId, tenantId, resourceGroup, token, 'aaaaaaaa-bbbb']) assert.ok(!output.includes(secret), `output leaks ${secret}`);
  assert.match(markdown, /recorded 404 ResourceNotFound, now 404 ResourceGroupNotFound/);
});

test('the limit caps what is sent and spreads it over capabilities', async () => {
  const fixtures = [1, 2, 3, 4].map(n => notFound(`cap-a.get.${n}`)).concat([1, 2].map(n => notFound(`cap-b.get.${n}`, 'cap-b')));
  const azure = fakeAzure(() => errorAnswer(404, 'ResourceNotFound', 'Not found.'));
  const { report } = await runParity({ fixtures, env, limit: 3, send: azure.send, ...quiet });
  assert.equal(report.total.sent, 3);
  assert.equal(azure.calls.length, 4);
  assert.equal(report.capabilities['cap-b'].sent, 1);
  assert.equal(report.skippedReasons['over the limit for this run'], 3);
  const filtered = await runParity({ fixtures, env, capability: 'cap-b', send: fakeAzure(() => errorAnswer(404, 'ResourceNotFound', 'Not found.')).send, ...quiet });
  assert.deepEqual(Object.keys(filtered.report.capabilities), ['cap-b']);
  await assert.rejects(runParity({ fixtures, env, limit: 0, send: azure.send, ...quiet }), ParityRunError);
});

test('throttling is retried a bounded number of times and never becomes drift', async () => {
  const azure = fakeAzure(() => ({ status: 429, headers: { 'retry-after': '1' }, text: '' }));
  const { report } = await runParity({ fixtures: [notFound('cap-a.get.1')], env, send: azure.send, ...quiet });
  assert.equal(azure.calls.length, 1 + 3);
  assert.equal(report.total.sent, 0);
  assert.match(report.skipped[0].reason, /no stable answer after retries \(HTTP 429\)/);
  let attempts = 0;
  const recovering = fakeAzure(() => (attempts++ ? errorAnswer(404, 'ResourceNotFound', 'Not found.') : { status: 503, headers: {}, text: '' }));
  assert.equal((await runParity({ fixtures: [notFound('cap-a.get.1')], env, send: recovering.send, ...quiet })).report.total.sameStatusAndCode, 1);
});

test('a delete is not sent when its target exists, and an unauthorized answer is not drift', async () => {
  const remove = fixture({ id: 'cap-a.widgets.delete.not-found', varianceId: 'not-found', request: { method: 'DELETE', body: null }, response: { status: 204, body: null } });
  const present = fakeAzure(() => ({ status: 200, headers: {}, text: '{}' }));
  const first = await runParity({ fixtures: [remove], env, send: present.send, ...quiet });
  assert.ok(!present.calls.some(call => call.method === 'DELETE'));
  assert.match(first.report.skipped[0].reason, /delete not sent/);
  const absent = fakeAzure(request => (request.method === 'GET' ? errorAnswer(404, 'ResourceNotFound', 'x') : { status: 204, headers: {}, text: '' }));
  assert.equal((await runParity({ fixtures: [remove], env, send: absent.send, ...quiet })).report.total.sameStatusAndCode, 1);
  const forbidden = fakeAzure(() => errorAnswer(403, 'AuthorizationFailed', 'no'));
  const third = await runParity({ fixtures: [fixture()], env, send: forbidden.send, ...quiet });
  assert.equal(third.report.total.changed, 0);
  assert.match(third.report.skipped[0].reason, /not authorized/);
});

test('a write Azure now accepts is deleted, verified, and stops further writes', async () => {
  const fixtures = [fixture(), fixture({ id: 'cap-a.widgets.createOrUpdate.missing-location', varianceId: 'missing-location' })];
  const azure = fakeAzure(request => {
    if (request.method === 'PUT') return { status: 201, headers: {}, text: '{}' };
    if (request.method === 'DELETE') return { status: 202, headers: {}, text: '' };
    return errorAnswer(404, 'ResourceNotFound', 'gone');
  });
  const { report, markdown, cleanupUnverified } = await runParity({ fixtures, env, send: azure.send, ...quiet });
  assert.equal(azure.calls.filter(call => call.method === 'PUT').length, 1);
  assert.deepEqual(report.unexpectedAcceptances, [{ id: fixtures[0].id, capabilityId: 'cap-a', deleteStatus: 202, verifiedDeleted: true }]);
  assert.equal(cleanupUnverified, false);
  assert.match(report.skipped[0].reason, /writes halted/);
  assert.match(markdown, /Accepted writes/);
  const stuck = fakeAzure(request => (request.method === 'DELETE' ? { status: 409, headers: {}, text: '' } : { status: request.method === 'PUT' ? 201 : 200, headers: {}, text: '{}' }));
  assert.equal((await runParity({ fixtures: [fixture()], env, send: stuck.send, ...quiet })).cleanupUnverified, true);
});

test('a run that cannot start fails instead of reporting', async () => {
  const azure = fakeAzure(() => errorAnswer(404, 'ResourceNotFound', 'x'));
  await assert.rejects(runParity({ fixtures: [notFound('a')], env: { ...env, GLOBALSTACK_REAL_AZURE_CONFORMANCE: '' }, send: azure.send, ...quiet }), /disabled/);
  await assert.rejects(runParity({ fixtures: [notFound('a')], env: { ...env, AZURE_SUBSCRIPTION_ID: 'nope' }, send: azure.send, ...quiet }), ParityRunError);
  await assert.rejects(runParity({ fixtures: [notFound('a')], env: { ...env, GLOBALSTACK_AZURE_SHARED_RESOURCE_GROUP: 'a/b' }, send: azure.send, ...quiet }), ParityRunError);
  await assert.rejects(runParity({ fixtures: [notFound('a')], env, send: azure.send, sleep: quiet.sleep, getToken: async () => '' }), /access token/);
  await assert.rejects(runParity({ fixtures: [notFound('a')], env, send: async () => ({ status: 404, headers: {}, text: '' }), ...quiet }), /resource group could not be read/);
  await assert.rejects(runParity({ fixtures: [notFound('a')], env, send: async () => ({ status: 401, headers: {}, text: '' }), ...quiet }), /401/);
  assert.equal(azure.calls.length, 0);
});

test('dry-run lists what would be sent and makes no network or token call', async () => {
  const fail = async () => { throw new Error('dry-run must not reach the network'); };
  const { report, markdown } = await runParity({ fixtures: await loadFixtures(), env: {}, dryRun: true, send: fail, getToken: fail });
  assert.equal(report.mode, 'dry-run');
  assert.equal(report.requestsMade, 0);
  assert.equal(report.planned, 200);
  assert.equal(report.wouldSend.length, 200);
  assert.equal(report.total.sent, 0);
  assert.ok(report.wouldSend.every(item => item.path.startsWith('/subscriptions/<subscription-id>/resourceGroups/<resource-group>/providers/')));
  assert.match(markdown, /## Would send/);
});

test('the workflow keeps its safety settings', async () => {
  const workflow = await readFile(new URL('../../.github/workflows/azure-parity.yml', import.meta.url), 'utf8');
  const triggers = workflow.slice(workflow.indexOf('\non:'), workflow.indexOf('\npermissions:'));
  assert.deepEqual(triggers.match(/^ {2}[a-z_]+:/gm), ['  schedule:', '  workflow_dispatch:']);
  assert.doesNotMatch(workflow, /pull_request|workflow_run|issue_comment|\bpush\b/);
  assert.match(workflow, /^permissions: \{\}$/m);
  const [recorded, report, live] = workflow.slice(workflow.indexOf('\n  recorded:')).split(/\n {2}(?:report|live):\n/);
  for (const job of [recorded, report, live]) assert.match(job, /if: .*github\.repository == 'haawklabs\/globalstack' && github\.ref == 'refs\/heads\/main'/);
  assert.match(live, /if: .* && vars\.AZURE_PARITY_LIVE == 'true'\n/);
  assert.match(recorded, /LIVE: \$\{\{ vars\.AZURE_PARITY_LIVE == 'true' \}\}/);
  assert.match(live, /environment: azure-parity/);
  assert.match(live, /id-token: write/);
  assert.doesNotMatch(live, /npm (install|ci)/);
  for (const job of [recorded, report]) assert.doesNotMatch(job, /id-token|^ {4}environment:|secrets\.|azure\/login|continue-on-error/m);
  assert.doesNotMatch(recorded, /deployments/);
  assert.match(report, /\n {4}needs: recorded\n {4}if: always\(\) && .* && vars\.AZURE_PARITY_LIVE != 'true'\n/);
  assert.match(report, /permissions:\n {6}deployments: write\n {4}steps:/);
  assert.match(report, /STATE: \$\{\{ needs\.recorded\.result == 'success' && 'success' \|\| 'failure' \}\}/);
  assert.match(report, /environment: "azure-parity"/);
  assert.match(report, /-f state="\$STATE"/);
  assert.match(report, /The live check is off/);
  assert.doesNotMatch(workflow, /client-secret|creds:|AZURE_CREDENTIALS|cancel-in-progress: true/);
  for (const use of workflow.match(/uses: \S+/g)) assert.match(use, /^uses: (actions\/(checkout|setup-node|upload-artifact)|azure\/login)@[0-9a-f]{40}$/);
  for (const block of workflow.split(/\n {6}- /).filter(step => /\n {8}run:/.test(step))) {
    assert.doesNotMatch(block.slice(block.indexOf('run:')), /\$\{\{/, 'run scripts must not interpolate expressions');
  }
});
