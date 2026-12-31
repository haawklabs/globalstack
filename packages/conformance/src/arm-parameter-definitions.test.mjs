import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';

const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/types';

async function start(t) {
  const server = createArmServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const put = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}?api-version=2022-09-01`, {
      method: 'PUT', headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, json: await response.json() };
  };
  await put(group, { location: 'westeurope' });
  let count = 0;
  return (definitions, parameter, value, outputs = {}) => put(`${group}/providers/Microsoft.Resources/deployments/d${count++}`, { properties: {
    mode: 'Incremental',
    parameters: value === undefined ? {} : { p: { value } },
    template: {
      $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', languageVersion: '2.0',
      definitions, parameters: { p: parameter }, resources: {}, outputs,
    },
  } });
}

const ref = name => ({ $ref: `#/definitions/${name}` });

test('a parameter takes the type and the constraints of the definition it names', async t => {
  const deploy = await start(t), definitions = { sku: { type: 'string', allowedValues: ['a', 'b'] }, alias: ref('sku'), box: { type: 'object', properties: { size: { type: 'int' } } }, pair: { type: 'array', prefixItems: [{ type: 'bool' }] }, key: { type: 'secureString' } };
  for (const [parameter, value, type] of [[ref('sku'), 'a', 'String'], [ref('alias'), 'b', 'String'], [ref('box/properties/size'), 3, 'Int'], [ref('pair/prefixItems/0'), true, 'Bool']]) {
    const { status, json } = await deploy(definitions, parameter, value);
    assert.ok([200, 201].includes(status), JSON.stringify(json));
    assert.deepEqual(json.properties.parameters.p, { type, value });
  }
  for (const [name, value, message] of [['sku', 'z', /not in its allowed values/], ['alias', 'z', /not in its allowed values/], ['sku', 5, /type is not valid/], ['sku', undefined, /is not provided/]]) {
    const { status, json } = await deploy(definitions, ref(name), value);
    assert.equal(status, 400);
    assert.match(json.error.message, message);
  }
});

test('a default, null and constraint of the parameter itself go before those of its definition', async t => {
  const deploy = await start(t), definitions = { name: { type: 'string', maxLength: 9, nullable: true }, computed: { type: 'string', defaultValue: "[concat('a', 'b')]" } };
  assert.equal((await deploy(definitions, ref('computed'))).json.properties.parameters.p.value, 'ab');
  assert.equal((await deploy(definitions, { ...ref('name'), defaultValue: 'own' })).json.properties.parameters.p.value, 'own');
  assert.equal((await deploy(definitions, ref('name'))).json.properties.parameters.p.value, null);
  assert.equal((await deploy(definitions, { ...ref('name'), maxLength: 2 }, 'abc')).status, 400);
});

test('a definition that is missing, circular or outside the template is refused by name', async t => {
  const deploy = await start(t), definitions = { a: ref('b'), b: ref('a'), untyped: {} };
  for (const target of ['#/definitions/none', '#/definitions/a', '#/definitions/untyped', '#/definitions/constructor', '#/parameters/p', 'https://example.com/type.json']) {
    const { status, json } = await deploy(definitions, { $ref: target }, 'x');
    assert.equal(status, 400);
    assert.ok(json.error.message.includes(target), json.error.message);
  }
});

test('the answer never shows a secret whose type is named or lies inside an object', async t => {
  const deploy = await start(t), secret = `value-${process.pid}`, inner = { type: 'object', properties: { key: { type: 'secureString' } } };
  const definitions = { key: { type: 'securestring' }, inner, outer: { type: 'object', properties: { inner: ref('inner') } } };
  for (const [parameter, value] of [[ref('key'), secret], [ref('inner'), { key: secret }], [ref('outer'), { inner: { key: secret } }], [inner, { key: secret }],
    [{ type: 'object', discriminator: { propertyName: 'kind', mapping: { x: inner } } }, { kind: 'x', key: secret }]]) {
    const { status, json } = await deploy(definitions, parameter, value);
    assert.ok([200, 201].includes(status), JSON.stringify(json));
    assert.ok(!JSON.stringify(json).includes(secret));
    assert.ok(!Object.hasOwn(json.properties.parameters.p, 'value'));
  }
});

test('a secure type that a parameter does not reach hides nothing', async t => {
  const deploy = await start(t), definitions = {
    key: { type: 'securestring' }, box: { type: 'object', properties: { a: ref('loop') } }, loop: ref('box'),
    mixed: { type: 'object', properties: { size: { type: 'int' }, metadata: ref('key') } },
  };
  for (const [name, type, value] of [['box', 'Object', { a: 1 }], ['mixed/properties/size', 'Int', 3]]) {
    assert.deepEqual((await deploy(definitions, ref(name), value)).json.properties.parameters.p, { type, value });
  }
  for (const [name, value] of [['mixed', { size: 3, metadata: 'k' }], ['mixed/properties/metadata', 'k']]) {
    assert.ok(!Object.hasOwn((await deploy(definitions, ref(name), value)).json.properties.parameters.p, 'value'));
  }
});

test('an output takes the type of the definition it names', async t => {
  const deploy = await start(t), definitions = { box: { type: 'object' } }, output = { ...ref('box'), value: "[parameters('p')]" };
  assert.deepEqual((await deploy(definitions, ref('box'), { a: 1 }, { o: output })).json.properties.outputs.o, { type: 'object', value: { a: 1 } });
  const { status, json } = await deploy(definitions, ref('box'), { a: 1 }, { o: { ...output, ...ref('none') } });
  assert.equal(status, 400);
  assert.match(json.error.message, /'#\/definitions\/none' of output 'o' is not defined/);
});

test('many parameters on a long chain of definitions end with an error, soon', async t => {
  const { expandDeploymentTemplate } = await import('../../azure-control-plane/src/server-support.mjs');
  const definitions = Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [`d${i}`, i ? ref(`d${i - 1}`) : { type: 'string' }]));
  const parameters = Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`p${i}`, { ...ref('d19999'), defaultValue: '' }]));
  const from = performance.now();
  assert.throws(() => expandDeploymentTemplate({ subscriptionId: '0', resourceGroupName: 'g', parameters: {}, template: { languageVersion: '2.0', definitions, parameters, resources: {} } }), /exceeds the evaluation limit/);
  const long = 'n'.repeat(100_000), named = Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`p${i}`, { ...ref('short'), defaultValue: '' }]));
  assert.throws(() => expandDeploymentTemplate({ subscriptionId: '0', resourceGroupName: 'g', parameters: {}, template: {
    languageVersion: '2.0', definitions: { short: ref(long), [long]: { type: 'string' } }, parameters: named, resources: {} } }), /exceeds the evaluation limit/);
  assert.ok(performance.now() - from < 20_000);
});
