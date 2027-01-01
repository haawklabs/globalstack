import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { main } from '../../../apps/emulator/cli.mjs';
import { allowedLocations, policyFixture, subscriptionScope } from './azure-policy-fixture.mjs';

const storage = 'Microsoft.Storage/storageAccounts';
const template = (resources, extra = {}) => ({ $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources, ...extra });
const account = (name, extra = {}) => ({ type: storage, apiVersion: '2023-05-01', name, location: '[resourceGroup().location]', sku: { name: 'Standard_LRS' }, kind: 'StorageV2', properties: {}, ...extra });

async function fixture(t, groups) {
  const f = await policyFixture(t, groups), directory = await mkdtemp(join(tmpdir(), 'gs-preflight-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let files = 0;
  const write = async (content, extension = 'json') => {
    const file = join(directory, `${files += 1}.${extension}`);
    await writeFile(file, typeof content === 'string' ? content : JSON.stringify(content));
    return file;
  };
  const run = async (...argv) => {
    let stdout = '', stderr = '';
    const code = await main(['preflight', '--endpoint', f.endpoint, ...argv], { stdout: { write: text => { stdout += text; } }, stderr: { write: text => { stderr += text; } } });
    return { code, stdout, stderr };
  };
  const state = () => JSON.stringify([f.store.resourceGroups, f.store.resources, f.store.deployments, f.store.deploymentOperations].map(map => [...map]));
  const check = async (content, ...argv) => {
    const before = state();
    const { code, stdout, stderr } = await run(await write(content), '--json', ...argv);
    assert.equal(state(), before, 'nothing is left behind');
    assert.equal(stderr, '');
    const report = JSON.parse(stdout);
    assert.equal(code, report.fails.length ? 1 : 0);
    return { ...report, codes: report.fails.map(item => `${item.check}: ${item.code}`), passed: report.passes.map(item => item.check), skipped: report.notChecked.map(item => item.check) };
  };
  return { ...f, write, run, check };
}

test('preflight catches known Azure failures, each under its check, and leaves nothing behind', async t => {
  const f = await fixture(t);
  assert.ok((await f.call('PUT', `${f.group('policy-rg')}/providers/${storage}/takenflight01`, { location: 'westus2', sku: { name: 'Standard_LRS' }, kind: 'StorageV2', properties: {} }, '2023-05-01')).status < 300);
  for (const [resource, expected] of [
    [account('preflight01', { apiVersion: '1999-01-01' }), 'API version: NoRegisteredProviderFound'],
    [account('preflight01', { location: 'moonbase' }), 'region: LocationNotAvailableForResourceType'],
    [account('preflight01', { sku: { name: 'Standard_FOO' } }), 'resource definition: InvalidAccountType'],
    [account('Not-Valid'), 'resource definition: AccountNameInvalid'],
    [account('takenflight01'), 'name availability: AlreadyExists'],
    [account("[parameters('missing')]"), 'template: InvalidTemplate'],
  ]) {
    const report = await f.check(template([resource]));
    assert.deepEqual(report.codes, [expected]);
    assert.ok(!report.passed.includes(expected.split(':')[0]), expected);
  }
  // Failures of different resources are reported together.
  const both = await f.check(template([account('preflight01', { apiVersion: '1999-01-01' }), account('takenflight01')]));
  assert.deepEqual(both.codes, ['API version: NoRegisteredProviderFound', 'name availability: AlreadyExists']);
  const update = await f.check(template([account('takenflight01')]), '--resource-group', 'policy-rg');
  assert.deepEqual(update.codes, [], 'an account that is updated keeps its name');
});

test('a template that passes deploys, and the report names what was not checked', async t => {
  const f = await fixture(t);
  const good = template([account('[parameters(\'name\')]'),
    { type: `${storage}/blobServices/containers`, apiVersion: '2023-05-01', name: "[concat(parameters('name'), '/default/data')]", dependsOn: ["[resourceId('Microsoft.Storage/storageAccounts', parameters('name'))]"], properties: {} },
    { type: 'Microsoft.Network/networkSecurityGroups', apiVersion: '2023-09-01', name: 'nsg', location: 'westus2', dependsOn: ["[resourceId('Microsoft.Storage/storageAccounts', parameters('name'))]"],
      tags: { blob: "[reference(resourceId('Microsoft.Storage/storageAccounts', parameters('name'))).primaryEndpoints.blob]" }, properties: {} }],
  { parameters: { name: { type: 'string' } } });
  const parameters = await f.write({ $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentParameters.json#', contentVersion: '1.0.0.0', parameters: { name: { value: 'preflight02' } } });
  const report = await f.check(good, '--parameters', parameters, '--resource-group', 'policy-rg');
  assert.deepEqual(report.codes, []);
  assert.deepEqual(report.passes.find(item => item.check === 'API version').resources.length, 3);
  assert.ok(report.notChecked.some(item => item.check === 'policy and values' && item.resourceId.endsWith('/nsg')), 'a value that needs a deployed resource');
  for (const check of ['policy', 'quota', 'SKU availability', 'name availability in Azure', 'deployment']) assert.ok(report.skipped.includes(check), check);
  const deployed = await f.call('PUT', `${f.group('policy-rg')}/providers/Microsoft.Resources/deployments/real`, { properties: { mode: 'Incremental', template: good, parameters: { name: { value: 'preflight02' } } } }, '2021-04-01');
  assert.equal(deployed.body.properties.provisioningState, 'Succeeded', JSON.stringify(deployed.body.properties.error));

  const text = await f.run(await f.write(good), '--parameters', parameters, '--resource-group', 'policy-rg');
  assert.equal(text.code, 0);
  assert.match(text.stdout, /^Checked against resource group policy-rg\.\n\nFails: none found\n\nPasses:\n[^]+\nNot checked:\n[^]+Azure can still refuse this template\.\n$/);
});

test('policies of the instance decide, also for a resource group that does not exist', async t => {
  const f = await fixture(t);
  assert.equal((await f.definition('locations', allowedLocations)).status, 201);
  assert.ok((await f.assign(subscriptionScope, 'locations', { policyDefinitionId: `${subscriptionScope}/providers/Microsoft.Authorization/policyDefinitions/locations`, parameters: { listOfAllowedLocations: { value: ['westus2'] } } })).status < 300);
  const content = template([account('preflight03')]);
  assert.deepEqual((await f.check(content, '--resource-group', 'planned-rg')).codes, ['resource group: ResourceGroupNotFound']);
  const denied = await f.check(content, '--resource-group', 'planned-rg', '--location', 'eastus');
  assert.deepEqual([denied.codes, denied.resourceGroupExists], [['policy: RequestDisallowedByPolicy'], false]);
  const allowed = await f.check(content, '--resource-group', 'planned-rg', '--location', 'westus2');
  assert.deepEqual(allowed.codes, []);
  assert.ok(allowed.passed.includes('policy'));
  assert.deepEqual((await f.check(content, '--resource-group', 'policy-rg', '--location', 'eastus')).codes, ['resource group: InvalidResourceGroupLocation']);
});

test('a group or a parent that exists nowhere fails, and an unknown reference is named', async t => {
  const f = await fixture(t);
  const module = (name, resources, extra = {}) => ({ type: 'Microsoft.Resources/deployments', apiVersion: '2021-04-01', name, ...extra, properties: { mode: 'Incremental', template: template(resources) } });
  const elsewhere = { location: 'westus2' };
  const missing = await f.check(template([module('inner', [account('preflight05', elsewhere), account('preflight06', elsewhere)], { resourceGroup: 'nowhere-rg' })]), '--resource-group', 'policy-rg');
  assert.deepEqual(missing.codes, ['resource group: ResourceGroupNotFound']);
  assert.match(missing.fails[0].message, /'nowhere-rg'/);
  assert.deepEqual((await f.check(template([module('inner', [], { resourceGroup: 'nowhere-rg' })]), '--resource-group', 'policy-rg')).codes, ['resource group: ResourceGroupNotFound'], 'also when it deploys nothing');
  assert.deepEqual((await f.check(template([module('inner', [account('preflight05', elsewhere)], { resourceGroup: 'policy-rg' })]))).codes, []);

  const container = { type: `${storage}/blobServices/containers`, apiVersion: '2023-05-01', name: 'preflight07/default/data', properties: {} };
  const orphan = await f.check(template([container]), '--resource-group', 'policy-rg');
  assert.deepEqual(orphan.codes, ['parent resource: ParentResourceNotFound']);
  assert.deepEqual((await f.check(template([account('preflight07'), { ...container, dependsOn: ["[resourceId('Microsoft.Storage/storageAccounts', 'preflight07')]"] }]), '--resource-group', 'policy-rg')).codes, []);

  const reads = name => template([account('preflight08', { tags: { of: `[reference(resourceId('Microsoft.Storage/storageAccounts', '${name}'), '2023-05-01').primaryEndpoints.blob]` } })]);
  const unread = (await f.check(reads('nowhere01'), '--resource-group', 'policy-rg')).notChecked.find(item => item.check === 'policy and values');
  assert.match(unread.reason, /^It reads \S+\/nowhere01, which is not in this instance\.$/);
});

test('values of secure parameters are not in the report', async t => {
  const f = await fixture(t), secret = 'Hidden.Value$7', inner = 'Nested(Value)8';
  const declared = { pw: { type: 'secureString' }, set: { type: 'secureObject' }, plain: { type: 'string' } };
  const parameters = await f.write({ pw: { value: secret }, set: { value: { part: ['Deep+Value9'] } }, plain: { value: 'Plain_Name' } });
  const nested = { type: 'Microsoft.Resources/deployments', apiVersion: '2021-04-01', name: 'inner', properties: { mode: 'Incremental', expressionEvaluationOptions: { scope: 'inner' },
    parameters: { own: { value: inner } }, template: template([account("[concat('n', parameters('own'))]", { location: 'westus2' })], { parameters: { own: { type: 'secureString' } } }) } };
  for (const [resources, shown] of [
    [[account("[concat('a', parameters('pw'), 'b')]")], 'a********b'],
    [[account("[toLower(parameters('pw'))]")], '********'],
    [[account('preflight09', { location: "[parameters('pw')]" })], '********'],
    [[account('preflight09', { sku: { name: "[parameters('set').part[0]]" } })], '********'],
    [[nested], 'n********'],
    [[account("[parameters('plain')]")], 'Plain_Name'],
  ]) {
    const { fails, passes, notChecked } = await f.check(template(resources, { parameters: declared }), '--parameters', parameters);
    const text = JSON.stringify([fails, passes, notChecked]);
    assert.ok(fails.length && text.includes(shown), text);
    assert.doesNotMatch(text, /hidden\.value|nested\(value|deep\+value/i);
  }
});

test('a secret that is an ordinary word or short is hidden in names and quoted values only', async t => {
  const f = await fixture(t), other = '********';
  const messages = async (type, value, resource) => {
    const { fails, notChecked } = await f.check(template([resource], { parameters: { p: { type } } }), '--parameters', await f.write({ p: { value } }), '--resource-group', 'policy-rg');
    assert.equal(fails.length, 1);
    return { id: fails[0].resourceId.split('/policy-rg').at(-1), message: fails[0].message, rest: JSON.stringify(notChecked) };
  };
  const invalid = name => `The storage account named ${name} is invalid. Storage account names must be between 3 and 24 characters in length and use numbers and lower-case letters only.`;
  const plainRest = (await messages('secureString', 'Unused-Value-1', account('Not-Valid'))).rest;
  const long = `Long+${randomBytes(4).toString('hex')}`;
  const members = { enabled: true, n: 1, s: 'a', region: 'westus2', type: storage, kind: 'storage' };
  for (const [type, value, name, shown] of [
    ['secureString', 'a', 'BAD-a-name', `BAD-${other}-name`],
    ['secureString', 'storage', 'My-storage', `My-${other}`],
    ['secureString', 'invalid', 'Not_storage', 'Not_storage'],
    ['secureString', 'characters', 'Xcharacters', `X${other}`],
    ['secureObject', members, 'BAD-a-1-true-name', `BAD-${other}-1-true-name`],
    ['secureString', long, `x${long}y`, `x${other}y`],
  ]) {
    const { id, message, rest } = await messages(type, value, account(name));
    assert.deepEqual([id, message, rest], [`/providers/${storage}/${shown}`, invalid(shown), plainRest], JSON.stringify(value));
  }
  // The lists of regions and versions in a message are not values of the template.
  const { message } = await messages('secureObject', members, account('preflight11', { location: 'moonbase' }));
  assert.match(message, /'moonbase'[^]+westus2/);
  assert.match((await messages('secureString', 'moonbase', account('preflight11', { location: 'moonbase' }))).message, /^The provided location '\*{8}' is not available for resource type 'Microsoft\.Storage\/storageAccounts'/);
});

test('a real group with the name of the stand-in is not used, and a name cannot forge a line', async t => {
  const f = await fixture(t, ['globalstack-preflight']);
  assert.ok((await f.call('PUT', f.group('globalstack-preflight'), { location: 'westus2' }, '2021-04-01')).status < 300);
  const { resourceGroup, resourceGroupExists, location } = await f.check(template([account('preflight10')]));
  assert.notEqual(resourceGroup, 'globalstack-preflight');
  assert.deepEqual([resourceGroupExists, location], [false, 'eastus']);
  const { code, stdout } = await f.run(await f.write(template([account('a\n\nPasses:\n  [everything]\u001b[2J\u202e')])));
  assert.equal(code, 1);
  assert.equal(stdout.match(/^Passes:/gm).length, 1);
  assert.doesNotMatch(stdout.replaceAll('\n', ''), /[\p{Cc}\p{Bidi_Control}]/u);
  assert.match(stdout, /\nFound 1 failure with the checks of GlobalStack\. Azure can answer differently\.\n$/);
});

test('a subscription template is checked with the resource group it creates', async t => {
  const f = await fixture(t);
  const schema = { $schema: 'https://schema.management.azure.com/schemas/2018-05-01/subscriptionDeploymentTemplate.json#' };
  const nested = resource => template([{ type: 'Microsoft.Resources/resourceGroups', apiVersion: '2021-04-01', name: 'made-rg', location: 'westus2', properties: {} },
    { type: 'Microsoft.Resources/deployments', apiVersion: '2021-04-01', name: 'inner', resourceGroup: 'made-rg', dependsOn: ['made-rg'], properties: { mode: 'Incremental', template: template([resource]) } }], schema);
  const passes = await f.check(nested(account('preflight04', { location: 'westus2' })));
  assert.deepEqual([passes.scope, passes.codes], ['subscription', []]);
  assert.deepEqual((await f.check(nested(account('preflight04', { location: 'westus2', apiVersion: '1999-01-01' })))).codes, ['API version: NoRegisteredProviderFound']);
  assert.deepEqual((await f.check(nested(account('preflight04', { location: 'westus2', tags: { group: '[resourceGroup().name]' } })))).codes, ['template: InvalidTemplate']);
});

test('a Bicep file, an unreadable file and a wrong call are refused with what to do', async t => {
  const f = await fixture(t);
  const bicep = await f.run(await f.write("param name string", 'bicep'));
  assert.equal(bicep.code, 2);
  assert.match(bicep.stderr, /az bicep build --file \S+\.bicep --outfile main\.json/);
  const parameters = await f.run(await f.write(template([])), '--parameters', 'main.bicepparam');
  assert.match(parameters.stderr, /az bicep build-params --file main\.bicepparam/);
  assert.match((await f.run(await f.write('not json'))).stderr, /is not a JSON object/);
  assert.match((await f.run('missing.json')).stderr, /Could not read missing\.json: ENOENT/);
  assert.equal((await f.run()).code, 2);
  const empty = await f.run(await f.write(template([])), '--resource-group', '');
  assert.deepEqual([empty.code, empty.stderr], [2, "Preflight failed: 'resourceGroup' must be a string that is not empty.\n"]);
  assert.equal((await f.call('POST', '/_globalstack/preflight', { template: template([]), resourceGroup: 5 })).status, 400);
  const unreachable = await f.run(await f.write(template([])), '--endpoint', 'http://127.0.0.1:9');
  assert.equal(unreachable.code, 2);
});
