import { isDeepStrictEqual } from 'node:util';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildRequest, maskMessage } from './check-azure-parity.mjs';
import { replayRequest } from '../../packages/conformance/src/azure-request-replay.mjs';

const read = path => JSON.parse(readFileSync(new URL('../../fixtures/' + path, import.meta.url), 'utf8'));
const batches = read('local-expectations/azure-group-rechecks.json');
const subscriptionId = '00000000-0000-0000-0000-000000000000';
const config = { subscriptionId, tenantId: subscriptionId, resourceGroup: 'rg-independent-check' };

// The redaction pass also removed the partition key definition and the two
// deliberately invalid inputs defined in core/src/azure-live-api-catalog.mjs.
function build(item, location) {
  const request = buildRequest(item, config);
  if (location) request.body.location = location;
  const props = request.body?.properties;
  if (props?.resource?.partitionKey === '<redacted>') {
    props.resource.partitionKey = {
      paths: item.varianceId === 'missing-partition-key-paths' ? [] : ['/pk'],
      kind: item.varianceId === 'invalid-partition-key-kind' ? 'InvalidKind' : 'Hash',
    };
  }
  if (props?.administratorLoginPassword === '<redacted>') {
    if (item.varianceId === 'unsupported-api-version') props.administratorLoginPassword = 'Test-value-8!';
    if (item.varianceId === 'missing-admin-password') props.administratorLoginPassword = '';
    if (item.varianceId === 'weak-admin-password') props.administratorLoginPassword = 'short';
  }
  assert.doesNotMatch(JSON.stringify(request), /<redacted>/);
  return request;
}

async function compare(item, request, expected, postgresRegions) {
  const response = await replayRequest({ ...item, request }, 'default', null, postgresRegions);
  const observed = {
    status: response.status, code: response.errorCode, message: maskMessage(response.message, [config.resourceGroup]),
  };
  if (Array.isArray(response.body?.value)) observed.count = response.body.value.length;
  if (expected.terminal) {
    const op = response.operation;
    observed.terminal = [op?.status, op?.error?.code, op?.error?.details?.[0]?.code].join('/');
  }
  const differences = ['status', 'code', 'message', 'count', 'terminal'].filter(key => expected[key] !== observed[key]);
  return { observed, differences };
}

const rows = [];
const ids = new Set();
for (const [index, batch] of batches.entries()) {
  for (const { id, method, ...expected } of batch.items) {
    const item = read('azure-captures/' + id + '.json');
    assert.equal(item.id, id);
    assert.equal(item.globalstack.validationDepth, 'capture-infrastructure-gap');
    assert.equal(item.request.method, method);
    const repeated = ids.has(id);
    assert.equal(repeated, index === 2);
    ids.add(id);
    const request = build(item, batch.location);
    const row = { id, method, repeated, location: request.body?.location ?? null, expected,
      ...await compare(item, request, expected, batch.postgresRegions) };
    if (batch.postgresRegions && item.resourceType === 'Microsoft.DBforPostgreSQL/flexibleServers') {
      row.withoutRegionalSettings = await compare(item, request, expected, null);
    }
    rows.push(row);
  }
}
const unique = rows.filter(r => !r.repeated);
// Independent requests in a clean group. Match against the standard catalogue,
// even for a request whose original capture required a provisioned parent.
const versions = [];
for (const { id, method, ...expected } of read('local-expectations/azure-version-rechecks.json').items) {
  const item = read('azure-captures/' + id + '.json');
  assert.equal(item.id, id);
  assert.equal(method, item.request.method);
  assert.ok(!ids.has(id));
  ids.add(id);
  const request = build(item);
  assert.ok(request.path.endsWith('?api-version=1900-01-01'));
  versions.push({ id, method, expected, ...await compare(item, request, expected, null) });
}
// Replay fresh observations with the same request substitutions as the Azure run.
// The group name has the same length, since ARM reports JSON column numbers.
const finalRows = [];
const group = 'rg-gs-rbac-0000000000';
const scope = '/subscriptions/' + subscriptionId + '/resourceGroups/' + group;
const region = { westus2: { versions: ['11', '12', '13', '14', '15', '16', '17', '18'] } };
for (const batch of read('local-expectations/azure-followup.json')) {
  for (const { id, method, ...capture } of batch.items) {
    assert.ok(!ids.has(id));
    ids.add(id);
    const item = read('azure-captures/' + id + '.json');
    assert.equal(item.id, id);
    const request = buildRequest(item, { ...config, resourceGroup: group });
    assert.equal(request.method, method);
    if (item.resourceType === 'Microsoft.ApiManagement/service') {
      request.path = request.path.replace(/\/[^/]+[?]/, '/' + capture.name + '?');
    }
    const pg = item.resourceType === 'Microsoft.DBforPostgreSQL/flexibleServers';
    if (pg) {
      request.body.properties.administratorLoginPassword = 'Test-value-8!';
      request.body.location = 'westus2';
    }
    const props = request.body.properties;
    if (props?.roleDefinitionId) {
      props.roleDefinitionId = props.roleDefinitionId.replace('{roleDefinitionsName}', '22222222-2222-4222-8222-222222222222');
    }
    assert.doesNotMatch(JSON.stringify(request), /<redacted>/);
    const result = await replayRequest({ ...item, request }, 'default', null, pg ? region : null);
    const body = result.body;
    const expected = { ...capture };
    const observed = { status: result.status };
    if (capture.status >= 300) {
      delete expected.location;
      delete expected.name;
      observed.code = result.errorCode;
      observed.message = maskMessage(result.message, [group]);
    } else if (capture.shape === 'object') {
      delete expected.location;
      delete expected.name;
      observed.shape = body;
      expected.shape = {};
    } else {
      observed.shape = body?.id ? 'resource' : 'missing';
      observed.type = body?.type;
      const path = request.path.split('?')[0];
      if (item.resourceType === 'Microsoft.Authorization/roleDefinitions') {
        observed.identity = body?.id?.replaceAll(scope, '<scope>').replaceAll(subscriptionId, '<sub>').replaceAll(path.split('/').at(-1), '<name>');
        observed.name = body?.name === path.split('/').at(-1);
        observed.properties = JSON.parse(JSON.stringify(body?.properties ?? {}, [
          'roleName', 'description', 'type', 'assignableScopes', 'permissions', 'actions', 'notActions', 'dataActions', 'notDataActions',
        ]).replaceAll(scope, '<scope>'));
      } else {
        observed.name = body?.name;
        observed.identity = body?.id?.toLowerCase() === path.toLowerCase();
        const location = value => value?.toLowerCase().replaceAll(' ', '');
        observed.location = location(body?.location);
        expected.location = location(expected.location);
        observed.state = body?.properties?.provisioningState;
      }
    }
    const differences = Object.keys(expected).filter(key => !isDeepStrictEqual(expected[key], observed[key]));
    finalRows.push({ id, method, expected, observed, differences });
  }
}


const summary = {
  finalTrials: finalRows.length,
  distinct: unique.length,
  matched: unique.filter(r => !r.differences.length).length,
  matchedWithoutRegionalSettings: unique.filter(r => !(r.withoutRegionalSettings ?? r).differences.length).length,
  additionalRegionalTrials: rows.length - unique.length,
  additionalVersionTrials: versions.length,
  failed: [...rows, ...versions, ...finalRows].filter(r => r.differences.length).length,
};
console.log(JSON.stringify({ summary, rows, versions, finalRows }, null, 2));
assert.equal(unique.length, 254);
assert.equal(versions.length, 15);
assert.equal(summary.additionalRegionalTrials, 2);
assert.equal(finalRows.length, 30);
assert.equal(summary.failed, 0);
