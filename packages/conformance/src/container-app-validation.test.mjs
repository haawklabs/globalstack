import assert from 'node:assert/strict';
import test from 'node:test';
import { validateDeployment } from '../../azure-control-plane/src/deployment-validation.mjs';

const environmentId = "[resourceId('Microsoft.App/managedEnvironments', 'env')]";
function check(changes, validationLevel = 'Provider', type = 'Microsoft.App/containerApps') {
  const properties = {
    managedEnvironmentId: environmentId,
    template: { containers: [{ name: 'web', image: 'example.invalid/web:v1', resources: { cpu: 0.5, memory: '1Gi' } }] },
    ...changes,
  };
  const resource = { type, apiVersion: '2024-03-01', name: 'orders', location: 'westus2', properties };
  const template = {
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0', resources: [resource],
  };
  return validateDeployment({
    subscriptionId: '00000000-0000-0000-0000-000000000000', resourceGroupName: 'apps', deploymentName: 'check',
    body: { properties: { mode: 'Incremental', validationLevel, template } },
  });
}

function rejects(changes, code, wrapper = 'ValidationForResourceFailed') {
  const { status, body } = check(changes);
  assert.equal(status, 400, code);
  assert.equal(body.error.code, 'InvalidTemplateDeployment');
  const [cause] = body.error.details;
  assert.equal(cause.code, wrapper);
  assert.equal(cause.details[0].code, code);
}

test('Container Apps validates environment IDs only at provider level', () => {
  rejects({ managedEnvironmentId: null }, 'ContainerAppMustContainOneEnv');
  rejects({ environmentId: "[resourceId('Microsoft.App/managedEnvironments', 'other')]" }, 'InvalidEnvironmentId');
  rejects({ managedEnvironmentId: '/bogus/environment' }, 'InvalidEnvironmentId');
  rejects({ environmentId: [environmentId] }, 'InvalidEnvironmentId');
  assert.equal(check({ managedEnvironmentId: 'bad' }, 'Template').status, 200);
  assert.equal(check({ managedEnvironmentId: null, environmentId }).status, 200);
  assert.equal(check({ environmentId }).status, 200);
});

test('Container Apps distinguishes absent, empty and incomplete containers', () => {
  rejects({ template: {} }, 'ContainerAppCreateMustContainContainer', 'ValidationForMultipleResourcesFailed');
  rejects({ template: { containers: [] } }, 'ContainerAppInvalidResourceTotal');
  rejects({ template: { containers: [{ name: 'web' }] } }, 'ContainerAppImageRequired');
  rejects({ template: { containers: [{ name: 'web', image: ' ' }] } }, 'ContainerAppInvalidImageFormat');
});

test('Container Apps checks revision mode, ingress and scaling', () => {
  rejects({ configuration: { activeRevisionsMode: 'Unknown' } }, 'ContainerAppInvalidSchema');
  rejects({ configuration: { activeRevisionsMode: 'Labels' } }, 'ContainerAppLabelsModeTargetLabelRequired');
  for (const targetPort of [-1, 65536]) {
    rejects({ configuration: { ingress: { targetPort } } }, 'ContainerAppInvalidIngressTargetPort');
  }
  for (const targetPort of [0, 65535]) {
    assert.equal(check({ configuration: { activeRevisionsMode: 'multiple', ingress: { targetPort } } }).status, 200);
  }
  const containers = [{ name: 'web', image: 'nginx' }];
  rejects({ template: { containers, scale: { minReplicas: 2, maxReplicas: 1 } } }, 'ContainerAppInvalidScaleSpec');
  assert.equal(check({ template: { containers, scale: { minReplicas: 1, maxReplicas: 1 } } }).status, 200);
});

test('mixed-case Container Apps types preserve provider validation and the environment alias', () => {
  for (const type of ['microsoft.app/containerapps', 'Microsoft.App/ContainerApps']) {
    const alias = { managedEnvironmentId: null, environmentId };
    assert.equal(check(alias, 'Provider', type).status, 200);
    const template = { containers: [{ name: 'web', image: 'nginx' }], scale: { minReplicas: 3, maxReplicas: 1 } };
    const result = check({ ...alias, template }, 'Provider', type);
    assert.equal(result.status, 400);
    assert.equal(result.body.error.details[0].details[0].code, 'ContainerAppInvalidScaleSpec');
  }
});
