import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const fixture = async name => JSON.parse(await readFile(new URL(
  `../../../fixtures/network-rule-boundaries/${name}.json`, import.meta.url), 'utf8'));

test('detached network security groups agree with Azure across paired rule boundaries', async t => {
  const plan = await fixture('plan');
  const expected = await fixture('azure');
  assert.equal(plan.length, 16);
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
      assert.equal(props.securityRules.length, 2);
      const fields = Object.keys(body.properties.securityRules[0].properties);
      const rules = Object.fromEntries(props.securityRules.map(rule => [
        rule.name, Object.fromEntries(fields.map(field => [field, rule.properties[field]])),
      ]));
      assert.deepEqual(rules, reference.rules);
    });
  }
});
