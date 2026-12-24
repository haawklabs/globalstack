import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dataFactoryFixture, factoryId } from './support/data-factory-fixture.mjs';

test('pipeline and trigger lists that are not arrays are rejected with 400', async t => {
  const { management, ok, child } = await dataFactoryFixture(t);
  await ok('PUT', factoryId('shapes'), { location: 'westus2' });
  const wait = extra => ({ properties: { activities: [{ name: 'pause', type: 'Wait', typeProperties: { waitTimeInSeconds: 1 }, ...extra }] } });
  await ok('PUT', child('shapes', 'pipelines', 'steady'), wait({ dependsOn: [], inputs: null }));

  for (const [field, value] of [['dependsOn', 5], ['dependsOn', {}], ['dependsOn', 'pause'], ['inputs', 5], ['inputs', {}], ['inputs', 'ds'], ['outputs', 5], ['outputs', {}], ['outputs', true]]) {
    const result = await management('PUT', child('shapes', 'pipelines', 'broken'), wait({ [field]: value }));
    assert.equal(result.status, 400, `${field} ${JSON.stringify(value)}`);
    assert.equal(result.body.error.code, 'BadRequest', `${field} ${JSON.stringify(value)}`);
    assert.match(result.body.error.message, new RegExp(`${field} of activity 'pause' must be an array`));
  }
  assert.equal((await management('GET', child('shapes', 'pipelines', 'broken'))).status, 404);

  for (const pipelines of [5, {}, 'steady', true]) {
    const result = await management('PUT', child('shapes', 'triggers', 'broken'), { properties: { type: 'ScheduleTrigger', pipelines, typeProperties: {} } });
    assert.equal(result.status, 400, JSON.stringify(pipelines));
    assert.equal(result.body.error.code, 'BadRequest', JSON.stringify(pipelines));
    assert.match(result.body.error.message, /trigger pipelines must be an array/);
  }
  assert.equal((await management('GET', child('shapes', 'triggers', 'broken'))).status, 404);
});
