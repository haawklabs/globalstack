import assert from 'node:assert/strict';
import test from 'node:test';
import { createReplayTransport } from './arm-replay-transport.mjs';
import { validateDeployment } from '../../azure-control-plane/src/deployment-validation.mjs';

function validate(location, severity = 3, validationLevel = 'Provider', type = 'Microsoft.Insights/metricAlerts') {
  const alert = {
    type, apiVersion: '2018-03-01', name: 'cpu-alert', location,
    properties: {
      enabled: false, severity, evaluationFrequency: 'PT1M', windowSize: 'PT5M',
      scopes: ["[resourceId('Microsoft.Compute/virtualMachines', 'worker')]"],
      criteria: { 'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria',
        allOf: [{ criterionType: 'StaticThresholdCriterion', name: 'cpu', metricName: 'Percentage CPU',
          operator: 'GreaterThan', threshold: 90, timeAggregation: 'Average' }] },
    },
  };
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0', resources: [alert] };
  return validateDeployment({ subscriptionId: '00000000-0000-0000-0000-000000000000', resourceGroupName: 'apps',
    deploymentName: 'check', body: { properties: { mode: 'Incremental', template, validationLevel } } });
}

test('metric alerts require global location and retain the nested provider error on invalid severity', () => {
  for (const location of ['global', 'Global', 'GLOBAL']) assert.equal(validate(location).status, 200);
  for (const [location, severity] of [['eastus', 3], ['westus2', 8], ['global', 8]]) {
    const result = validate(location, severity);
    assert.equal(result.status, 400);
    assert.equal(result.body.error.code, 'InvalidTemplateDeployment');
    assert.equal(result.body.error.details[0].code, 'BadRequest');
  }
  assert.equal(validate('eastus', 3, 'Template').status, 200);
});

test('mixed-case metric alert types retain location and severity checks', () => {
  for (const [location, severity] of [['eastus', 3], ['global', 8]]) {
    const result = validate(location, severity, 'Provider', 'microsoft.insights/metricalerts');
    assert.equal(result.status, 400);
    assert.equal(result.body.error.details[0].code, 'BadRequest');
  }
});

test('metric alert validation enforces global location under ProviderNoRbac and rejects missing or malformed locations', () => {
  const noRbac = validate('eastus', 3, 'ProviderNoRbac');
  assert.equal(noRbac.status, 400);
  assert.equal(noRbac.body.error.details[0].code, 'BadRequest');
  assert.equal(validate('global', 3, 'ProviderNoRbac').status, 200);
  const missing = validate(undefined, 3);
  assert.equal(missing.status, 400);
  assert.equal(missing.body.error.details[0].code, 'BadRequest');
  const malformed = validate('global!');
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.error.code, 'InvalidResourceLocation');
});

test('first metric alert PUT returns 200', async () => {
  const call = createReplayTransport();
  const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/apps';
  await call('PUT', group + '?api-version=2022-09-01', { location: 'eastus' });
  const path = group + '/providers/Microsoft.Insights/metricAlerts/cpu-alert?api-version=2018-03-01';
  const properties = { severity: 3, enabled: false, scopes: [group + '/providers/Microsoft.Compute/virtualMachines/worker'],
    criteria: { allOf: [{ name: 'cpu', metricName: 'Percentage CPU', operator: 'GreaterThan', threshold: 90, timeAggregation: 'Average' }] } };
  assert.equal((await call('PUT', path, { location: 'global', properties })).status, 200);
});
