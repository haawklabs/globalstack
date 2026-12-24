import assert from 'node:assert/strict';
import { test } from 'node:test';
import { computeFixture, scaleSetBody } from './compute-fixture.mjs';

test('scale set writes reject profile lists that are not arrays of objects', async t => {
  const f = await computeFixture(t);
  const withIpConfigurations = value => {
    const body = scaleSetBody();
    body.properties.virtualMachineProfile.networkProfile.networkInterfaceConfigurations[0].properties.ipConfigurations = value;
    return body;
  };
  const cases = [
    ['ipConfigurations {}', withIpConfigurations({})],
    ['ipConfigurations 5', withIpConfigurations(5)],
    ['extensions {}', scaleSetBody({ extensions: {} })],
    ['extensions "x"', scaleSetBody({ extensions: 'x' })],
    ['ipConfigurations "x"', withIpConfigurations('x')],
    ['extensions [null]', scaleSetBody({ extensions: [null] })],
    ['extensions [5]', scaleSetBody({ extensions: [5] })],
  ];
  for (const [label, body] of cases) {
    const result = await f.call('PUT', f.vmss('bad'), body);
    assert.equal(result.status, 400, label);
    assert.equal(result.body.error.code, 'InvalidRequestContent', label);
  }
  assert.equal((await f.call('GET', f.vmss('bad'))).status, 404);
  assert.equal((await f.call('PUT', f.vmss('good'), scaleSetBody({ capacity: 1 }))).status, 201);
});
