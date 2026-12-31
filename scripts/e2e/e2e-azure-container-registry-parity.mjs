import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  httpJson,
  providerPathWithoutApiVersion,
  resourceGroupPath,
  root,
  runPlatformMatrix,
  subscriptionId,
  withArmServer,
} from './parity-support.mjs';

// These checks read the emulator's own diagnostics, which Azure bodies leave out by default.
process.env.GLOBALSTACK_ARM_DIAGNOSTICS = 'include';

const outRoot = join(root, 'dist', 'e2e', 'azure-container-registry-parity');

function errorCode(result) {
  return result.body?.error?.code
    ?? result.body?.errors?.[0]?.code
    ?? result.body?.code
    ?? result.body?.Code
    ?? result.body?.title
    ?? null;
}

function providerPath(resourceGroup, providerNamespace, typePath, apiVersion = '2023-07-01') {
  return `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/${providerNamespace}/${typePath}?api-version=${apiVersion}`;
}

function registryBody(overrides = {}) {
  return {
    location: 'eastus',
    sku: { name: 'Basic' },
    properties: {
      adminUserEnabled: false,
      publicNetworkAccess: 'Enabled',
      ...(overrides.properties ?? {}),
    },
    ...Object.fromEntries(Object.entries(overrides).filter(([key]) => key !== 'properties')),
  };
}

function registryDeploymentBody(registryName) {
  return {
    properties: {
      mode: 'Incremental',
      template: {
        $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
        contentVersion: '1.0.0.0',
        parameters: {
          registryName: { type: 'string', defaultValue: registryName },
        },
        resources: [
          {
            type: 'Microsoft.ContainerRegistry/registries',
            apiVersion: '2023-07-01',
            name: "[parameters('registryName')]",
            location: 'eastus',
            sku: { name: 'Basic' },
            properties: {
              adminUserEnabled: false,
              publicNetworkAccess: 'Enabled',
            },
          },
        ],
        outputs: {
          registryName: { type: 'string', value: "[parameters('registryName')]" },
        },
      },
    },
  };
}

async function runControlPlaneMatrix() {
  const cases = [];
  const suffix = Date.now().toString(36).slice(-8).toLowerCase();
  const resourceGroup = `rg-gs-acr-parity-${suffix}`;
  const missingResourceGroup = `rg-gs-acr-missing-${suffix}`;
  const registryName = `acr${suffix}`.replace(/[^a-zA-Z0-9]/g, '').slice(0, 40);

  async function record(name, fn) {
    const startedAt = Date.now();
    try {
      const detail = await fn();
      cases.push({
        name,
        ok: true,
        durationMs: Date.now() - startedAt,
        ...detail,
      });
      console.log(`PASS ${name}`);
    } catch (error) {
      cases.push({
        name,
        ok: false,
        durationMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : String(error),
      });
      console.error(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  await withArmServer(async (armPort) => {
    const registryPath = `registries/${registryName}`;

    await record('unauthenticated ARM request is rejected', async () => {
      const result = await httpJson(armPort, 'GET', `/subscriptions/${subscriptionId}`, undefined, { auth: false });
      assert.equal(result.status, 401);
      assert.equal(errorCode(result), 'InvalidAuthenticationToken');
      return { status: result.status, errorCode: errorCode(result) };
    });

    await record('malformed bearer token is rejected', async () => {
      const result = await httpJson(
        armPort,
        'GET',
        providerPath(resourceGroup, 'Microsoft.ContainerRegistry', registryPath),
        undefined,
        { headers: { authorization: 'Bearer' } },
      );
      assert.equal(result.status, 401);
      assert.equal(errorCode(result), 'InvalidAuthenticationToken');
      return { status: result.status, errorCode: errorCode(result) };
    });

    await record('wrong bearer token is rejected', async () => {
      const result = await httpJson(
        armPort,
        'GET',
        providerPath(resourceGroup, 'Microsoft.ContainerRegistry', registryPath),
        undefined,
        { headers: { authorization: 'Bearer not-the-globalstack-local-token' } },
      );
      assert.equal(result.status, 401);
      assert.equal(errorCode(result), 'InvalidAuthenticationToken');
      return { status: result.status, errorCode: errorCode(result) };
    });

    await record('subscription mismatch is rejected', async () => {
      const result = await httpJson(
        armPort,
        'GET',
        `/subscriptions/11111111-1111-1111-1111-111111111111/resourceGroups/${resourceGroup}/providers/Microsoft.ContainerRegistry/${registryPath}?api-version=2023-07-01`,
      );
      assert.equal(result.status, 403);
      assert.equal(errorCode(result), 'AuthorizationFailed');
      return { status: result.status, errorCode: errorCode(result) };
    });

    await record('missing api-version is rejected', async () => {
      const result = await httpJson(
        armPort,
        'PUT',
        providerPathWithoutApiVersion(resourceGroup, 'Microsoft.ContainerRegistry', registryPath),
        registryBody(),
      );
      assert.equal(result.status, 400);
      assert.equal(errorCode(result), 'MissingApiVersionParameter');
      return { status: result.status, errorCode: errorCode(result) };
    });

    await record('registry create requires an existing resource group', async () => {
      const result = await httpJson(
        armPort,
        'PUT',
        providerPath(missingResourceGroup, 'Microsoft.ContainerRegistry', registryPath),
        registryBody(),
      );
      assert.equal(result.status, 404);
      assert.equal(errorCode(result), 'ResourceGroupNotFound');
      return { status: result.status, errorCode: errorCode(result) };
    });

    await record('resource group create succeeds', async () => {
      const result = await httpJson(armPort, 'PUT', resourceGroupPath(resourceGroup), {
        location: 'eastus',
        tags: { purpose: 'globalstack-container-registry-parity', ttl: 'ephemeral' },
      });
      assert.equal(result.status, 201);
      assert.equal(result.body.name, resourceGroup);
      return { status: result.status, resourceId: result.body.id };
    });

    await record('registry empty body is rejected', async () => {
      const result = await httpJson(armPort, 'PUT', providerPath(resourceGroup, 'Microsoft.ContainerRegistry', registryPath), {});
      assert.equal(result.status, 400);
      assert.equal(errorCode(result), 'LocationRequired');
      return { status: result.status, errorCode: errorCode(result) };
    });

    await record('registry invalid location is rejected', async () => {
      const result = await httpJson(
        armPort,
        'PUT',
        providerPath(resourceGroup, 'Microsoft.ContainerRegistry', registryPath),
        registryBody({ location: 'globalstack-invalid-location' }),
      );
      assert.equal(result.status, 400);
      assert.equal(errorCode(result), 'InvalidResourceLocation');
      return { status: result.status, errorCode: errorCode(result) };
    });

    await record('registry minimal body without sku preserves captured validation', async () => {
      const result = await httpJson(
        armPort,
        'PUT',
        providerPath(resourceGroup, 'Microsoft.ContainerRegistry', registryPath),
        { location: 'eastus', properties: {} },
      );
      assert.equal(result.status, 400);
      assert.equal(errorCode(result), 'One or more validation errors occurred.');
      assert.equal(result.body.errors.Sku[0], 'The Sku field is required.');
      return { status: result.status, errorCode: errorCode(result) };
    });

    await record('registry invalid name is rejected', async () => {
      const result = await httpJson(
        armPort,
        'PUT',
        providerPath(resourceGroup, 'Microsoft.ContainerRegistry', 'registries/bad-registry'),
        registryBody(),
      );
      assert.equal(result.status, 400);
      assert.equal(errorCode(result), 'InvalidResourceName');
      return { status: result.status, errorCode: errorCode(result) };
    });

    await record('registry invalid sku is rejected', async () => {
      const result = await httpJson(
        armPort,
        'PUT',
        providerPath(resourceGroup, 'Microsoft.ContainerRegistry', registryPath),
        registryBody({ sku: { name: 'GlobalStack_InvalidSku_For_Conformance' } }),
      );
      assert.equal(result.status, 400);
      assert.equal(errorCode(result), 'SkuNameInvalid');
      return { status: result.status, errorCode: errorCode(result) };
    });

    await record('registry adminUserEnabled must be boolean', async () => {
      const result = await httpJson(
        armPort,
        'PUT',
        providerPath(resourceGroup, 'Microsoft.ContainerRegistry', registryPath),
        registryBody({ properties: { adminUserEnabled: 'true' } }),
      );
      assert.equal(result.status, 400);
      assert.equal(errorCode(result), 'InvalidRequestBody');
      return { status: result.status, errorCode: errorCode(result) };
    });

    await record('registry publicNetworkAccess must be valid enum', async () => {
      const result = await httpJson(
        armPort,
        'PUT',
        providerPath(resourceGroup, 'Microsoft.ContainerRegistry', registryPath),
        registryBody({ properties: { publicNetworkAccess: 'Maybe' } }),
      );
      assert.equal(result.status, 400);
      assert.equal(errorCode(result), 'InvalidRequestBody');
      return { status: result.status, errorCode: errorCode(result) };
    });

    await record('valid registry create succeeds with loginServer metadata', async () => {
      const result = await httpJson(armPort, 'PUT', providerPath(resourceGroup, 'Microsoft.ContainerRegistry', registryPath), registryBody({
        tags: { workload: 'mlops-image-builds' },
      }));
      assert.equal(result.status, 201);
      assert.equal(result.body.type, 'Microsoft.ContainerRegistry/registries');
      assert.equal(result.body.properties.provisioningState, 'Succeeded');
      assert.equal(result.body.properties.loginServer, `${registryName}.azurecr.io`);
      assert.equal(result.body.globalstack.capabilityId, 'container-registry');
      assert.equal(result.body.properties.adminUserEnabled, false);
      return { status: result.status, loginServer: result.body.properties.loginServer };
    });

    await record('registry get returns Succeeded and capability metadata', async () => {
      const result = await httpJson(armPort, 'GET', providerPath(resourceGroup, 'Microsoft.ContainerRegistry', registryPath));
      assert.equal(result.status, 200);
      assert.equal(result.body.properties.provisioningState, 'Succeeded');
      assert.equal(result.body.globalstack.capabilityId, 'container-registry');
      assert.equal(result.body.properties.adminUserEnabled, false);
      return { status: result.status, resourceId: result.body.id };
    });

    await record('registry update preserves loginServer metadata', async () => {
      const result = await httpJson(armPort, 'PUT', providerPath(resourceGroup, 'Microsoft.ContainerRegistry', registryPath), registryBody({
        tags: { workload: 'robotics-image-promotion' },
        properties: { adminUserEnabled: true },
      }));
      assert.equal(result.status, 200);
      assert.equal(result.body.tags.workload, 'robotics-image-promotion');
      assert.equal(result.body.properties.loginServer, `${registryName}.azurecr.io`);
      assert.equal(result.body.properties.adminUserEnabled, true);
      return { status: result.status, resourceId: result.body.id };
    });

    await record('registry list includes created registry', async () => {
      const result = await httpJson(armPort, 'GET', providerPath(resourceGroup, 'Microsoft.ContainerRegistry', 'registries'));
      assert.equal(result.status, 200);
      assert.equal(result.body.value.find(item => item.name === registryName)?.properties.adminUserEnabled, true);
      return { status: result.status, count: result.body.value.length };
    });

    await record('ARM template deployment can create registry', async () => {
      const deploymentName = `acr-deploy-${suffix}`;
      const templateRegistry = `acrt${suffix}`.replace(/[^a-zA-Z0-9]/g, '').slice(0, 40);
      const result = await httpJson(
        armPort,
        'PUT',
        `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.Resources/deployments/${deploymentName}?api-version=2022-09-01`,
        registryDeploymentBody(templateRegistry),
      );
      assert.equal(result.status, 201);
      assert.equal(result.body.properties.provisioningState, 'Succeeded');
      assert.ok(result.body.properties.globalstackDeploymentSteps.some(step => step.id.includes(`/registries/${templateRegistry}`)));
      return { status: result.status, deploymentName };
    });

    await record('registry delete succeeds', async () => {
      const result = await httpJson(armPort, 'DELETE', providerPath(resourceGroup, 'Microsoft.ContainerRegistry', registryPath));
      assert.equal(result.status, 200);
      return { status: result.status };
    });

    await record('registry get after delete is not found', async () => {
      const result = await httpJson(armPort, 'GET', providerPath(resourceGroup, 'Microsoft.ContainerRegistry', registryPath));
      assert.equal(result.status, 404);
      assert.equal(errorCode(result), 'ResourceNotFound');
      return { status: result.status, errorCode: errorCode(result) };
    });

    await record('resource group delete succeeds', async () => {
      const result = await httpJson(armPort, 'DELETE', resourceGroupPath(resourceGroup));
      assert.equal(result.status, 202);
      return { status: result.status };
    });

    await record('resource group get after delete is not found', async () => {
      const result = await httpJson(armPort, 'GET', resourceGroupPath(resourceGroup));
      assert.equal(result.status, 404);
      assert.equal(errorCode(result), 'ResourceGroupNotFound');
      return { status: result.status, errorCode: errorCode(result) };
    });
  });

  const failed = cases.filter(item => !item.ok);
  return {
    ok: failed.length === 0,
    total: cases.length,
    failedCount: failed.length,
    resourceGroup,
    registryName,
    cases,
  };
}

function markdown(report) {
  const lines = [
    '# Azure Container Registry Parity E2E Report',
    '',
    `Status: ${report.ok ? 'pass' : 'fail'}`,
    `Generated: ${report.generatedAt}`,
    '',
    '## Control Plane',
    '',
    `- Passed: ${report.controlPlane.total - report.controlPlane.failedCount}/${report.controlPlane.total}`,
    `- Registry under test: ${report.controlPlane.registryName}`,
    '',
    '| Case | Status | HTTP | Error Code |',
    '|---|---|---:|---|',
  ];

  for (const item of report.controlPlane.cases) {
    lines.push(`| ${item.name} | ${item.ok ? 'pass' : 'fail'} | ${item.status ?? ''} | ${item.errorCode ?? item.error ?? ''} |`);
  }

  lines.push('');
  lines.push('## Platform Matrix');
  lines.push('');
  if (report.platformMatrix.skipped) {
    lines.push(`- Skipped: ${report.platformMatrix.reason}`);
  } else {
    lines.push(`- Passed: ${report.platformMatrix.passedCount}/${report.platformMatrix.expectedPlatforms}`);
    lines.push('');
    lines.push('| Platform | Status | Final Stage | Provisioning State |');
    lines.push('|---|---|---|---|');
    for (const item of report.platformMatrix.results) {
      lines.push(`| ${item.platformId} | ${item.ok ? 'pass' : 'fail'} | ${item.finalStage ?? ''} | ${item.provisioningState ?? ''} |`);
    }
  }
  lines.push('');
  lines.push('## Claim Boundary');
  lines.push('');
  lines.push('This run proves local GlobalStack handling for the listed Azure Container Registry ARM registry lifecycle, captured missing-SKU validation, ARM-template deployment, and all-platform runner deployment paths. It does not mark Container Registry as 99%-complete or cloudValidated for image transfers, ACR Tasks, webhooks, geo-replication, private endpoints, content trust, repository attributes, scope map enforcement, throttling, quarantine, signing, OCI referrers, or every live Azure validation edge.');
  lines.push('');
  return `${lines.join('\n')}\n`;
}

await mkdir(outRoot, { recursive: true });

const controlPlane = await runControlPlaneMatrix();
const platformMatrix = await runPlatformMatrix();
const report = {
  generatedAt: new Date().toISOString(),
  ok: controlPlane.ok && platformMatrix.ok,
  scope: 'Azure Container Registry ARM registry lifecycle, captured missing-SKU validation, ARM-template deployment, and all-platform GlobalStack lifecycle smoke.',
  claimBoundary: 'Local parity evidence for the enumerated cases only; not a full Azure Container Registry cloudValidated claim.',
  controlPlane,
  platformMatrix,
};

await writeFile(join(outRoot, 'results.json'), `${JSON.stringify(report, null, 2)}\n`);
await writeFile(join(outRoot, 'report.md'), markdown(report));

console.log(`Azure Container Registry parity E2E ${report.ok ? 'passed' : 'failed'}; report: ${join(outRoot, 'report.md')}`);
if (!report.ok) process.exit(1);
