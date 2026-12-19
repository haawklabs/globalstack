import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const fixture = async name => JSON.parse(await readFile(new URL(
  `../../../fixtures/network-rule-boundaries/${name}.json`, import.meta.url), 'utf8'));

// The recorded plan is an assertion only. Build all HTTP inputs from constants.
function ruleCases() {
  const common = {
    sourceAddressPrefix: '10.81.0.0/16', sourcePortRange: '*', destinationAddressPrefix: '*',
  };
  return ['Inbound', 'Outbound'].flatMap(direction => {
    const opposite = direction === 'Inbound' ? 'Outbound' : 'Inbound';
    const first = { ...common, direction, priority: 100, protocol: 'Tcp', destinationPortRange: '8443' };
    const second = {
      ...common, direction, priority: 4096, protocol: 'Udp', destinationPortRange: '9001', access: 'Deny',
    };
    const variants = {
      paired: {},
      opposite: { direction: opposite, priority: 100 },
      duplicate: { priority: 100 },
      low: { priority: 99 },
      high: { priority: 4097 },
      'bad-port': { destinationPortRange: '65536' },
      range: { destinationPortRange: '12000-12003' },
      deny: {},
    };
    return Object.entries(variants).map(([name, overrides]) => {
      const securityRules = [
        { name: 'one', properties: { ...first, access: name === 'deny' ? 'Deny' : 'Allow' } },
        { name: 'two', properties: { ...second, ...overrides } },
      ];
      return {
        id: direction.toLowerCase() + '-' + name,
        body: { location: 'eastus', properties: { securityRules } },
      };
    });
  });
}

test('detached network security groups agree with Azure across paired rule boundaries', async t => {
  const plan = ruleCases();
  assert.deepEqual(plan, await fixture('plan'));
  assert.equal(plan.length, 16);
  await compare(t, plan, await fixture('azure'));
});

async function compare(t, plan, expected) {

  assert.deepEqual(plan.map(row => row.id).sort(), Object.keys(expected).sort());
  const store = new ResourceStore();
  const sub = '00000000-0000-0000-0000-000000000000';
  store.putResourceGroup(sub, 'rules', { location: 'eastus' });
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/subscriptions/${sub}/resourceGroups/rules/providers/Microsoft.Network`;
  for (const { id, body } of plan) {
    await t.test(id, async () => {
      const url = `${base}/networkSecurityGroups/gsx-${id}?api-version=2023-09-01`;
      const headers = { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' };
      const read = () => fetch(url, { headers, redirect: 'error' });
      assert.equal((await read()).status, 404);
      const result = await fetch(url, { method: 'PUT', headers, body: JSON.stringify(body), redirect: 'error' });
      const reference = expected[id];
      assert.equal(result.status, reference.status);
      if (reference.error) {
        assert.equal((await result.json()).error.code, reference.error);
        assert.equal(reference.absent, true);
        assert.equal((await read()).status, 404);
        return;
      }
      let props;
      for (let i = 0; i < 20; i++) {
        const response = await read();
        assert.equal(response.status, 200);
        props = (await response.json()).properties;
        if (props.provisioningState === 'Succeeded') break;
      }
      assert.equal(props.provisioningState, 'Succeeded');
      assert.equal(props.securityRules.length, body.properties.securityRules.length);
      const fields = Object.keys(body.properties.securityRules[0].properties);
      const rules = Object.fromEntries(props.securityRules.map(rule => [
        rule.name, Object.fromEntries(fields.map(field => [field, rule.properties[field]])),
      ]));
      assert.deepEqual(rules, reference.rules);
    });
  }
}

// Frozen before the first Azure write. Six accepted rules and six rejected rules.
// No live endpoint or account identifiers are needed to repeat the comparison.
test('outbound UDP destination port boundaries agree with Azure', async t => {
  const ports = {
    'udp-zero': '0', 'zero-range': '0-65535', same: '443-443', reversed: '444-443',
    above: '65000-65536', spaced: '80,443', any: '*', padded: '0443', incomplete: '443-',
    negative: '-1', max: '65535', empty: '',
  };
  const plan = Object.entries(ports).map(([id, destinationPortRange]) => {
    const properties = { access: 'Deny', direction: 'Outbound', priority: 377, protocol: 'Udp',
      sourceAddressPrefix: '*', destinationAddressPrefix: '10.37.0.0/16', sourcePortRange: '*', destinationPortRange };
    return { id, body: { location: 'eastus', properties: { securityRules: [{ name: 'egress', properties }] } } };
  });
  await compare(t, plan, await fixture('udp'));
});
