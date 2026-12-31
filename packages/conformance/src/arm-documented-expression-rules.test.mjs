import assert from 'node:assert/strict';
import test from 'node:test';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { createWorkflowRunner } from '../../azure-data-plane/src/workflow-runner.mjs';
import { evaluateArmValue, expandDeploymentTemplate, formatArmDateTime, localIdentity } from '../../azure-control-plane/src/server-support.mjs';

// Each case follows a rule from Microsoft's ARM template documentation under
// learn.microsoft.com/azure/azure-resource-manager/templates/.
const subscription = localIdentity.subscriptionId;
const schema = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0' };
const scope = { __subscriptionId: subscription, __resourceGroupName: 'rg-rules', __resourceGroupLocation: 'westus2' };
const expand = (template, parameters = {}, extra = {}) => expandDeploymentTemplate({ template: { ...schema, ...template }, parameters,
  subscriptionId: subscription, resourceGroupName: 'rg-rules', resourceGroupLocation: 'westus2', deploymentName: 'rules', ...extra });
const outputs = (template, parameters) => Object.fromEntries(Object.entries(expand(template, parameters).outputs).map(([name, output]) => [name, output.value]));
const rejects = (fn, code) => assert.throws(fn, error => error.code === code);

async function fixture(t, options = {}) {
  const store = new ResourceStore();
  const arm = createArmServer({ store, ...options });
  await new Promise(done => arm.listen(0, '127.0.0.1', done));
  t.after(() => { arm.closeAllConnections?.(); return new Promise(done => arm.close(done)); });
  const base = `http://127.0.0.1:${arm.address().port}`, group = `/subscriptions/${subscription}/resourceGroups/rg-rules`;
  const call = async (method, path, body) => { const r = await fetch(`${base}${path}`, { method, body: body && JSON.stringify(body),
    headers: { authorization: `Bearer ${localIdentity.accessToken}`, 'content-type': 'application/json' } }); return { status: r.status, body: await r.json().catch(() => null) }; };
  await call('PUT', `${group}?api-version=2021-04-01`, { location: 'westus2' });
  const deploy = (name, template, parameters = {}) => call('PUT', `${group}/providers/Microsoft.Resources/deployments/${name}?api-version=2022-09-01`,
    { properties: { mode: 'Incremental', template: { ...schema, ...template }, parameters } });
  return { call, group, deploy, store };
}

// template-expressions: "Template functions and their parameters are case-insensitive."
test('function names and parameter and variable names are case-insensitive', () => {
  const context = { ...scope, appName: 'Orchard', __variables: { suffix: 'East' } };
  assert.equal(evaluateArmValue("[tolower(parameters('APPNAME'))]", context), 'orchard');
  assert.equal(evaluateArmValue("[TOUPPER(Variables('SUFFIX'))]", context), 'EAST');
  assert.equal(evaluateArmValue("[CONCAT(toLower('A'), toupper('b'))]", context), 'aB');
  assert.equal(evaluateArmValue("[resourceid('Microsoft.Web/sites', 'orchard')]", context),
    `/subscriptions/${subscription}/resourceGroups/rg-rules/providers/Microsoft.Web/sites/orchard`);
  // Quoted text is data, not a function call.
  assert.equal(evaluateArmValue("[concat('tolower(', 'X)')]", context), 'tolower(X)');
});

// resource-dependency: the dependsOn example passes 'Microsoft.Network/virtualNetworks/' (trailing slash) to resourceId.
test('a trailing slash on a resource type adds no type segment', () => {
  const group = `/subscriptions/${subscription}/resourceGroups/rg-rules/providers`;
  assert.equal(evaluateArmValue("[resourceId('Microsoft.Network/virtualNetworks/', 'net-a')]", scope), `${group}/Microsoft.Network/virtualNetworks/net-a`);
  assert.equal(evaluateArmValue("[resourceId('Microsoft.Network/virtualNetworks/subnets/', 'net-a', 'front')]", scope),
    `${group}/Microsoft.Network/virtualNetworks/net-a/subnets/front`);
  assert.equal(evaluateArmValue("[resourceId('other-rg', 'Microsoft.KeyVault/vaults/', 'vault-a')]", scope),
    `/subscriptions/${subscription}/resourceGroups/other-rg/providers/Microsoft.KeyVault/vaults/vault-a`);
  assert.equal(evaluateArmValue("[subscriptionResourceId('Microsoft.Authorization/roleDefinitions/', 'role-a')]", scope),
    `/subscriptions/${subscription}/providers/Microsoft.Authorization/roleDefinitions/role-a`);
  rejects(() => evaluateArmValue("[resourceId('Microsoft.Network/virtualNetworks/subnets/', 'net-a')]", scope), undefined);
});

// template-functions-string#format: composite formatting as System.String.Format, including the documented N0 example.
test('format() follows .NET composite formatting', () => {
  const context = { ...scope, greeting: 'Hello', name: 'User', numberToFormat: 8175133 };
  assert.equal(evaluateArmValue("[format('{0}, {1}. Formatted number: {2:N0}', parameters('greeting'), parameters('name'), parameters('numberToFormat'))]", context),
    'Hello, User. Formatted number: 8,175,133');
  assert.equal(evaluateArmValue("[format('{{\"id\": \"{0}\"}}', 'abc')]", context), '{"id": "abc"}');
  assert.deepEqual(evaluateArmValue("[json(format('{{\"size\": {0}}}', 3))]", context), { size: 3 });
  assert.equal(evaluateArmValue("[format('[{0,4}|{1,-4}|{2:D3}|{2:X}]', 'ab', 'cd', 26)]", context), '[  ab|cd  |026|1A]');
  assert.equal(evaluateArmValue("[format('{0}-{0}', 'twin')]", context), 'twin-twin');
  rejects(() => evaluateArmValue("[format('{1}', 'only')]", context), 'InvalidTemplate');
});

// template-expressions: only a string that starts with [ and ends with ] is an expression; [[ escapes the first bracket.
const plainText = Object.assign({ '[open': 'key', '[[open': 'key' }, ...["listKeys('/a', 'b')", "listCredentials('/a', 'b')", "listSecrets('/a', 'b')", "reference('a').b", "concat('a', 'b')", "parameters('a')",
  "variables('a')", "resourceId('a/b', 'c')", 'resourceGroup().location', 'subscription().subscriptionId', 'copyIndex()', "if(equals(1, 1), 'a', 'b')", 'true()', "'hello'", '"hello"',
  '[open', '[[open', 'open]'].map((text, index) => ({ [`plain${index}`]: text })));
const identity = (name, tags) => ({ type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: '2023-01-31', name, location: 'westus2', tags });
const object = value => ({ type: 'object', value });
const nestedIn = (scope, template, parameters) => ({ type: 'Microsoft.Resources/deployments', apiVersion: '2022-09-01', name: `nested-${scope}`,
  properties: { mode: 'Incremental', expressionEvaluationOptions: { scope }, template: { ...schema, ...template }, parameters } });

test('text without brackets, quoted text and escaped text are never evaluated, in any part of a template', async t => {
  const written = { ...plainText, escaped: "[[toLower('A')]", "[[toUpper('k')]": 'key', "concat('a', 'b')": 'key', evaluated: "[toLower('A')]", "[toLower('KEY')]": 'key' };
  const read = { ...plainText, escaped: "[toLower('A')]", "[toUpper('k')]": 'key', "concat('a', 'b')": 'key', evaluated: 'a', key: 'key' };
  // A parameter value in a request is a value: even text in brackets is not evaluated.
  const supplied = { ...plainText, bracketed: "[toLower('A')]", spaced: " [toLower('A')]", escaped: "[[toLower('A')]", "[toLower('KEY')]": 'key' };
  const f = await fixture(t);
  const deployed = await f.deploy('literals', {
    parameters: { supplied: { type: 'object' }, defaulted: { type: 'object', defaultValue: written } },
    variables: { literal: written, copy: [{ name: 'looped', count: 1, input: written }] },
    resources: [
      identity('id-tag', written), identity('id-variable', "[variables('literal')]"), identity('id-default', "[parameters('defaulted')]"), identity('id-supplied', "[parameters('supplied')]"),
      { type: 'Microsoft.Network/virtualNetworks', apiVersion: '2023-09-01', name: 'net-property', location: 'westus2',
        properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] }, subnets: [{ name: 'a', properties: { addressPrefix: '10.0.0.0/24', description: "listKeys('/a', 'b')" } }] } },
      nestedIn('inner', { parameters: { literal: { type: 'object' }, supplied: { type: 'object' }, defaulted: { type: 'object', defaultValue: written } }, variables: { literal: written },
        resources: [identity('id-inner', written), identity('id-inner-literal', "[parameters('literal')]"), identity('id-inner-supplied', "[parameters('supplied')]"),
          identity('id-inner-default', "[parameters('defaulted')]"), identity('id-inner-variable', "[variables('literal')]")],
        outputs: { literal: object(written) } }, { literal: { value: written }, supplied: { value: "[parameters('supplied')]" } }),
      nestedIn('outer', { resources: [identity('id-outer', written), identity('id-outer-supplied', "[parameters('supplied')]"), identity('id-outer-variable', "[variables('literal')]")],
        outputs: { literal: object(written) } }),
    ],
    outputs: { literal: object(written), variable: object("[variables('literal')]"), looped: object("[variables('looped')[0]]"), defaulted: object("[parameters('defaulted')]"),
      supplied: object("[parameters('supplied')]"), inner: object("[reference('nested-inner').outputs.literal.value]"), outer: object("[reference('nested-outer').outputs.literal.value]") },
  }, { supplied: { value: supplied } });
  assert.equal(deployed.body?.properties?.provisioningState, 'Succeeded', JSON.stringify(deployed.body));
  for (const [name, output] of Object.entries(deployed.body.properties.outputs)) assert.deepEqual(output.value, name === 'supplied' ? supplied : read, `output ${name}`);
  for (const name of ['tag', 'variable', 'default', 'supplied', 'inner', 'inner-literal', 'inner-supplied', 'inner-default', 'inner-variable', 'outer', 'outer-supplied', 'outer-variable']) {
    const stored = await f.call('GET', `${f.group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-${name}?api-version=2023-01-31`);
    assert.deepEqual(stored.body.tags, name.endsWith('supplied') ? supplied : read, `tags of id-${name}`);
  }
  const network = await f.call('GET', `${f.group}/providers/Microsoft.Network/virtualNetworks/net-property?api-version=2023-09-01`);
  assert.equal(network.body.properties.subnets[0].properties.description, "listKeys('/a', 'b')");
  const [group] = expand({ resources: [{ type: 'Microsoft.Resources/resourceGroups', apiVersion: '2021-04-01', name: 'rg-tags', location: 'westus2', tags: written }] }).operations;
  assert.deepEqual(group.body.tags, read);
});

test('quoted text in an expression that names a call does not delay or change the expression', () => {
  const [operation] = expand({ resources: [{ ...identity("[concat('id-', replace('reference(x', 'reference(', ''))]", { late: "[concat('copyIndex()', copyIndex(), reference('id-other').name)]" }),
    copy: { name: 'loop', count: 1 } }] }).operations;
  assert.equal(operation.providerRoute.typePath, 'userAssignedIdentities/id-x');
  assert.equal(operation.body.tags.late, "[concat('copyIndex()', 0, reference('id-other').name)]");
  rejects(() => evaluateArmValue("[concat(unquoted, 'a')]", scope), 'GlobalStackTemplateExpressionNotImplemented');
});

const outputValues = async (f, name, template, parameters) => {
  const deployed = await f.deploy(name, template, parameters);
  assert.equal(deployed.body?.properties?.provisioningState, 'Succeeded', JSON.stringify(deployed.body));
  return Object.fromEntries(Object.entries(deployed.body.properties.outputs).map(([key, output]) => [key, output.value]));
};

test('a supplied value comes back unchanged from every pass, whatever its strings, keys and copy arrays hold', async t => {
  const pieces = ['[', '[[', ']', ']]', "'", '"', ' ', 'copyIndex()'];
  const odd = [...pieces, ...pieces.flatMap(first => pieces.flatMap(second => [`${first}${second}`, `${first}a${second}`, `${first}a${second}]`]))];
  const loop = { copy: [{ name: 'x', count: 1, input: "[toLower('A')]" }] };
  const f = await fixture(t);
  // Tags hold at most 50 names.
  for (let from = 0; from < odd.length; from += 40) {
    const supplied = { ...Object.fromEntries(odd.slice(from, from + 40).map(text => [text, text])), ...loop, list: [loop, { inner: loop }] };
    const values = await outputValues(f, 'round-trip', {
      parameters: { p: { type: 'object' } }, variables: { v: "[parameters('p')]" },
      functions: [{ namespace: 'own', members: { same: { parameters: [{ name: 'x', type: 'object' }], output: object("[parameters('x')]") } } }],
      resources: [identity('id-round', "[parameters('p')]"),
        nestedIn('inner', { parameters: { p: { type: 'object' } }, resources: [identity('id-round-inner', "[parameters('p')]")], outputs: { p: object("[parameters('p')]") } }, { p: { value: "[parameters('p')]" } }),
        nestedIn('outer', { resources: [identity('id-round-outer', "[parameters('p')]")], outputs: { p: object("[parameters('p')]") } })],
      outputs: { direct: object("[parameters('p')]"), variable: object("[variables('v')]"), called: object("[own.same(parameters('p'))]"),
        looped: { type: 'array', copy: { count: 1, input: "[parameters('p')]" } },
        inner: object("[reference('nested-inner').outputs.p.value]"), outer: object("[reference('nested-outer').outputs.p.value]") },
    }, { p: { value: supplied } });
    assert.deepEqual(values, { direct: supplied, variable: supplied, called: supplied, looped: [supplied], inner: supplied, outer: supplied });
    for (const name of ['id-round', 'id-round-inner', 'id-round-outer']) {
      const stored = await f.call('GET', `${f.group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/${name}?api-version=2023-01-31`);
      assert.deepEqual(stored.body.tags, supplied, name);
    }
  }
});

test('an object key that reads a resource delays the parameters of a nested deployment', async t => {
  for (const scope of ['inner', 'outer']) {
    const f = await fixture(t);
    const key = "[reference('producer').outputs.k.value]";
    const values = await outputValues(f, `late-key-${scope}`, {
      resources: [
        { ...nestedIn(scope, { parameters: { p: { type: 'object' } }, resources: [], outputs: { p: object(scope === 'inner' ? "[parameters('p')]" : { [key]: 'v' }) } }, { p: { value: { [key]: 'v' } } }), dependsOn: ['producer'] },
        { ...nestedIn('inner', { resources: [identity('id-producer', {})], outputs: { k: { type: 'string', value: "[reference('id-producer', '2023-01-31', 'Full').location]" } } }), name: 'producer' },
      ],
      outputs: { p: object(`[reference('nested-${scope}').outputs.p.value]`) },
    });
    assert.deepEqual(values.p, { westus2: 'v' }, scope);
  }
  const { operations } = expand({ resources: [identity('id-reader', { "[reference('id-source').principalId]": 'v' }), identity('id-source', {})] });
  assert.deepEqual(operations.map(operation => operation.providerRoute.typePath.split('/').at(-1)), ['id-source', 'id-reader']);
});

// template-expressions: "To escape single quotes in an ARM expression output, double up the single quotes."
test("a doubled single quote in a string literal is one quote", () => {
  assert.deepEqual(evaluateArmValue("[createObject('abc', '''quoted''')]", scope), { abc: "'quoted'" });
  assert.equal(evaluateArmValue("[concat('it''s', ' fine')]", scope), "it's fine");
});

// copy-variables: concat('item', copyIndex('stringArray', 1)) yields item1 to item5.
test('concat() joins strings with integers', () => {
  assert.deepEqual(outputs({
    parameters: { itemCount: { type: 'int', defaultValue: 3 } },
    variables: { copy: [{ name: 'labels', count: "[parameters('itemCount')]", input: "[concat('label', copyIndex('labels', 1))]" }] },
    outputs: { labels: { type: 'array', value: "[variables('labels')]" } },
  }).labels, ['label1', 'label2', 'label3']);
  rejects(() => evaluateArmValue("[concat(createArray('a'), 'b')]", scope), 'InvalidTemplate');
});

// template-functions-numeric#copyindex: without a loop name, copyIndex() is the resource iteration, also inside a property loop.
test('copyIndex() without a loop name keeps the resource iteration inside a property loop', () => {
  const { operations } = expand({ resources: [{
    type: 'Microsoft.Compute/disks', apiVersion: '2023-04-02', name: "[concat('host', copyIndex())]", location: 'westus2',
    copy: { name: 'hosts', count: 2 },
    properties: { copy: [{ name: 'parts', count: 2, input: { label: "[concat('host', copyIndex(), '-part', copyIndex('parts'))]" } }] },
  }] });
  assert.deepEqual(operations.map(operation => operation.body.properties.parts.map(part => part.label)),
    [['host0-part0', 'host0-part1'], ['host1-part0', 'host1-part1']]);
});

test('parameter defaults allow nested calls and reuse the result', async t => {
  const f = await fixture(t);
  const parameters = { key: { type: 'string', defaultValue: "[format('Db!{0}Aa9', newGuid())]" },
    year: { type: 'string', defaultValue: "[concat('year', utcNow('yyyy'))]" } };
  const key = { type: 'string', value: "[parameters('key')]" };
  const template = { ...schema, parameters, resources: [], outputs: { first: key, second: key, year: { type: 'string', value: "[parameters('year')]" } } };
  const validate = template => f.call('POST', `${f.group}/providers/Microsoft.Resources/deployments/check/validate?api-version=2022-09-01`,
    { properties: { mode: 'Incremental', template } });
  assert.equal((await validate(template)).status, 200);
  const result = await outputValues(f, 'defaults', template);
  assert.match(result.first, /^Db![a-f0-9-]{36}Aa9$/);
  assert.equal(result.first, result.second);
  assert.match(result.year, /^year[0-9]{4}$/);
  const nested = { ...schema, resources: [{ type: 'Microsoft.Resources/deployments', apiVersion: '2022-09-01', name: 'child',
    properties: { mode: 'Incremental', template } }] };
  assert.equal((await validate(nested)).status, 200);
  assert.equal((await f.deploy('parent', nested)).body.properties.provisioningState, 'Succeeded');
  parameters.key.defaultValue = '[newGuid(1)]';
  assert.equal((await outputValues(f, 'given', template, { key: { value: 'given' } })).first, 'given');
  const bad = await f.deploy('bad', { resources: [identity('untouched', { key: "[format('Db!{0}Aa9', newGuid())]" })] });
  assert.equal(bad.status, 400);
  assert.equal(f.store.resources.size, 0);
});

// template-functions-date#utcnow: default format yyyyMMddTHHmmssZ, .NET standard and custom formats, parameter defaults only.
test('utcNow() formats the current time and is allowed only in parameter default values', () => {
  const instant = new Date(Date.UTC(2019, 2, 5, 17, 53, 18));
  assert.equal(formatArmDateTime(instant), '20190305T175318Z');
  assert.equal(formatArmDateTime(instant, 'd'), '03/05/2019');
  assert.equal(formatArmDateTime(instant, 'M d'), '3 5');
  assert.equal(formatArmDateTime(instant, 'u'), '2019-03-05 17:53:18Z');
  assert.equal(formatArmDateTime(instant, 'yyyy-MM-ddTHH:mm'), '2019-03-05T17:53');
  const before = new Date().toISOString().slice(0, 4);
  const values = outputs({ parameters: { stamp: { type: 'string', defaultValue: "[utcNow('yyyy')]" } }, outputs: { stamp: { type: 'string', value: "[parameters('stamp')]" } } });
  assert.ok([before, new Date().toISOString().slice(0, 4)].includes(values.stamp));
  rejects(() => outputs({ outputs: { stamp: { type: 'string', value: '[utcNow()]' } } }), 'InvalidTemplate');
  rejects(() => outputs({ variables: { id: '[newGuid()]' }, outputs: { id: { type: 'string', value: "[variables('id')]" } } }), 'InvalidTemplate');
});

// template-functions-deployment#deployment: name and properties for an inline template; templateLink only for a linked one.
test('deployment() describes the current inline deployment', async t => {
  const template = {
    resources: [],
    parameters: { label: { type: 'string', defaultValue: "[deployment().name]" } },
    outputs: {
      label: { type: 'string', value: "[parameters('label')]" },
      mode: { type: 'string', value: '[deployment().properties.mode]' },
      version: { type: 'string', value: '[deployment().properties.template.contentVersion]' },
      linked: { type: 'bool', value: "[contains(deployment().properties, 'templateLink')]" },
    },
  };
  const f = await fixture(t);
  const deployed = await f.deploy('describe-me', template);
  assert.equal(deployed.body?.properties?.provisioningState, 'Succeeded', JSON.stringify(deployed.body));
  assert.deepEqual(Object.fromEntries(Object.entries(deployed.body.properties.outputs).map(([name, output]) => [name, output.value])),
    { label: 'describe-me', mode: 'Incremental', version: '1.0.0.0', linked: false });
  // The response reports the value the defaulted parameter was deployed with.
  assert.equal(deployed.body.properties.parameters.label.value, 'describe-me');
  const linked = await f.deploy('linked-uri', { resources: [], parameters: { base: { type: 'string', defaultValue: '[deployment().properties.templateLink.uri]' } } });
  assert.equal(linked.status, 400);
  assert.equal(linked.body.error.code, 'InvalidTemplate');
});

// template-functions-resource#reference: a resource in the same template may be referenced by name; reference and list
// functions given a name are implicit dependencies (resource-dependency), and dependsOn accepts a name or a copy loop name.
test('reference() by resource name resolves and orders the referenced resource first', () => {
  const identity = name => ({ type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: '2023-01-31', name, location: 'westus2' });
  const { operations } = expand({ resources: [
    { ...identity('id-reader'), tags: { principal: "[reference('id-source').principalId]" } },
    { ...identity('id-waiter'), dependsOn: ['id-copies', 'id-named'] },
    { ...identity("[concat('id-copy', copyIndex())]"), copy: { name: 'id-copies', count: 2 } },
    identity('id-named'),
    identity('id-source'),
  ] });
  const order = operations.map(operation => operation.providerRoute.typePath.split('/').at(-1));
  assert.ok(order.indexOf('id-source') < order.indexOf('id-reader'), order.join());
  for (const dependency of ['id-copy0', 'id-copy1', 'id-named']) assert.ok(order.indexOf(dependency) < order.indexOf('id-waiter'), order.join());
});

test('reference() by name reads the resource deployed by the same template', async t => {
  const f = await fixture(t);
  const deployed = await f.deploy('by-name', {
    resources: [{ type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: '2023-01-31', name: 'id-by-name', location: 'westus2' }],
    outputs: {
      principal: { type: 'string', value: "[reference('id-by-name').principalId]" },
      // Property names are matched without regard to case, as in the documented 'Full').Identity example.
      location: { type: 'string', value: "[reference('id-by-name', '2023-01-31', 'Full').Location]" },
    },
  });
  assert.equal(deployed.body?.properties?.provisioningState, 'Succeeded', JSON.stringify(deployed.body));
  const stored = await f.call('GET', `${f.group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-by-name?api-version=2023-01-31`);
  assert.equal(deployed.body.properties.outputs.principal.value, stored.body.properties.principalId);
  assert.equal(deployed.body.properties.outputs.location.value, 'westus2');
});

// template-functions-resource#list: Microsoft.Logic/workflows/triggers implements listCallbackUrl.
test('listCallbackUrl() returns the callback of a workflow trigger deployed earlier in the template', async t => {
  const runner = createWorkflowRunner();
  const f = await fixture(t, { workflowRunner: runner, onResourcePut: ({ resourceType, resource }) => {
    if (resourceType === 'Microsoft.Logic/workflows') runner.registerWorkflow({ workflowName: resource.name, properties: resource.properties });
  } });
  const workflow = { type: 'Microsoft.Logic/workflows', apiVersion: '2019-05-01', name: 'flow-callback', location: 'westus2', properties: {
    state: 'Enabled', definition: { $schema: 'https://schema.management.azure.com/providers/Microsoft.Logic/schemas/2016-06-01/workflowdefinition.json#',
      contentVersion: '1.0.0.0', triggers: { incoming: { type: 'Request', kind: 'Http', inputs: { schema: {} } } }, actions: {} } } };
  const trigger = "resourceId('Microsoft.Logic/workflows/triggers', 'flow-callback', 'incoming')";
  const deployed = await f.deploy('callback', {
    resources: [workflow, { type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: '2023-01-31', name: 'id-callback', location: 'westus2',
      dependsOn: ["[resourceId('Microsoft.Logic/workflows', 'flow-callback')]"], tags: { callback: `[listCallbackUrl(${trigger}, '2019-05-01').value]` } }],
    outputs: { method: { type: 'string', value: `[listCallbackUrl(${trigger}, '2019-05-01').method]` } },
  });
  assert.equal(deployed.body?.properties?.provisioningState, 'Succeeded', JSON.stringify(deployed.body));
  const stored = await f.call('GET', `${f.group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-callback?api-version=2023-01-31`);
  const direct = await f.call('POST', `${f.group}/providers/Microsoft.Logic/workflows/flow-callback/triggers/incoming/listCallbackUrl?api-version=2019-05-01`);
  assert.equal(stored.body.tags.callback, direct.body.value);
  assert.equal(deployed.body.properties.outputs.method.value, direct.body.method);
});
