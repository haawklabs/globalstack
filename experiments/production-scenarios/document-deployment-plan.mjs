import { assertDocumentPilotLocation } from './document-pilot-group.mjs';
import assert from 'node:assert/strict';
import { documentKeyVaultProbeValues } from './document-key-vault-probe.mjs';
import { combinedDocumentScope } from './document-combined-cleanup.mjs';

// This plan contains no target switch. Each environment supplies its own ARM
// outputs, while the templates, application settings and dependency order agree.
export function documentDeploymentPlan(manifest, config) {
  const s = combinedDocumentScope(manifest), name = s.w.service;
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  for (const key of ['tenantId', 'scannerAudience', 'apiAudience', 'allowedClientId', 'allowedPrincipalId']) {
    assert.match(config[key] ?? '', uuid, `Missing or invalid ${key}`);
  }
  assertDocumentPilotLocation(config.location);
  assert.ok(typeof config.administratorName === 'string' && config.administratorName.length > 0);
  const common = { serviceName: name, location: config.location, runId: manifest.runId };
  const output = (results, stage, key) => {
    const value = results[stage]?.[key]?.value;
    assert.ok(typeof value === 'string' && value.length > 0, `Missing ${stage}.${key} deployment output`);
    return value;
  };
  const image = (images, kind) => {
    assert.match(images[kind] ?? '', new RegExp(`^${name}images\\.azurecr\\.io/[a-z0-9/_-]+@sha256:[a-f0-9]{64}$`),
      `A digest-pinned ${kind} image in the run registry is required`);
    return images[kind];
  };
  const settings = (results, role) => Object.entries({
    ENTRA_TENANT_ID: config.tenantId, API_AUDIENCE: config.apiAudience,
    API_ALLOWED_CLIENTS: config.allowedClientId,
    DB_AUTH_MODE: 'entra', DB_HOST: output(results, 'database', 'databaseHost'),
    DB_NAME: output(results, 'database', 'databaseName'), DB_USER: `${name}_${role}`,
    STORAGE_ENDPOINT: output(results, 'data', 'blobEndpoint'), STORAGE_RESOURCE_ID: output(results, 'data', 'accountId'),
    LANDING_CONTAINER: 'landing', QUARANTINE_CONTAINER: 'quarantine', PROJECTION_CONTAINER: 'clean-projection',
    SCANNER_ENDPOINT: `https://${output(results, 'scannerApp', 'hostname')}`,
    SCANNER_SCOPE: `api://${config.scannerAudience}/.default`,
    SEARCH_ENDPOINT: output(results, 'search', 'searchEndpoint'), SEARCH_INDEX: 'documents',
    FAILURES_NAMESPACE: output(results, 'failures', 'namespaceHost'),
    FAILURES_QUEUE: output(results, 'failures', 'queueName'),
    ...(s.keyVault && role === 'worker' ? {
      DOCUMENT_KEY_VAULT_DIAGNOSTIC_ENABLED: 'true', KEY_VAULT_ENDPOINT: output(results, 'keyVault', 'vaultUri'),
      DOCUMENT_KEY_VAULT_ALLOWED_SECRET: output(results, 'keyVault', 'allowedSecretId').split('/').at(-1),
      DOCUMENT_KEY_VAULT_DENIED_SECRET: output(results, 'keyVault', 'deniedSecretId').split('/').at(-1),
    } : {}),
    ...(role === 'worker' ? { DOCUMENT_EVENT_DIAGNOSTIC_ENABLED: 'true', DOCUMENT_DATABASE_DIAGNOSTIC_ENABLED: 'true',
      EVENT_DIAGNOSTICS_CONTAINER: 'event-diagnostics' } : {}),
  }).map(([name, value]) => ({ name, value }));
  const step = (stage, file, id, dependencies, values) => ({ stage, file, id, dependencies,
    parameters(results = {}, images = {}) {
      for (const dependency of dependencies) assert.ok(results[dependency], `Missing dependency ${dependency} for ${stage}`);
      return Object.fromEntries(Object.entries({ ...values(results, images), runId: manifest.runId })
        .map(([key, value]) => [key, { value }]));
    } });
  return [
    ...(s.egress ? [step('egress', 'document-egress-network', s.egress.deployment, [], () => common)] : []),
    step('workerHost', 'worker-host', s.w.deployments[0], [], () => ({ ...common,
      publisherPrincipalId: manifest.publisher, roleAssignmentNames: manifest.roles.slice(0, 6) })),
    ...(s.keyVault ? [step('keyVault', 'document-key-vault', s.keyVault.deployment, ['workerHost'], () => ({ ...common,
      tenantId: config.tenantId, workerIdentityName: `${name}-worker`, roleAssignmentName: manifest.keyVaultReadRole,
      ...documentKeyVaultProbeValues(manifest.runId) }))] : []),
    step('scannerHost', 'scanner-host', s.c.deployments[0], ['workerHost', ...(s.egress ? ['egress'] : [])], results => ({ ...common,
      ...(s.egress ? { infrastructureSubnetId: output(results, 'egress', 'infrastructureSubnetId') } : {}),
      publisherPrincipalId: manifest.publisher, roleAssignmentNames: [manifest.roles[6], manifest.roles[5]] })),
    step('database', 'document-postgres-roles', s.p.deployment, ['scannerHost'], () => ({ ...common,
      tenantId: config.tenantId, administratorObjectId: manifest.publisher, administratorName: config.administratorName })),
    step('data', 'document-data', s.d.deployments[0], ['database'], () => ({
      accountName: `${name}docs`, workerIdentityName: `${name}-worker`, publisherPrincipalId: manifest.publisher,
      roleAssignmentNames: manifest.documentRoles.slice(0, 2), location: config.location })),
    step('search', 'document-search', s.s.deployments[2], ['data'], () => ({ ...common,
      publisherPrincipalId: manifest.publisher, workerIdentityName: `${name}-worker`, ingressIdentityName: `${name}-ingress`,
      storageAccountName: `${name}docs`, roleAssignmentNames: manifest.searchRoles,
      operatorDataMutation: manifest.operatorSearchDataMutation === true })),
    step('failures', 'document-failures', s.failureDeployment, ['database'], () => ({
      namespaceName: `${name}-failures`, location: config.location,
      workerIdentityName: `${name}-worker`, roleAssignmentNames: manifest.failureRoles })),
    ...(manifest.operatorFailureQueueRead ? [step('failureObserver', 'document-failure-observer', s.failureObserverDeployment, ['failures'], () => ({
      namespaceName: `${name}-failures`, runId: manifest.runId, operatorPrincipalId: manifest.publisher,
      operatorRoleAssignmentName: manifest.failureObserverRole }))] : []),
    step('ingressRegistry', 'document-ingress-registry-grant', s.i.deployments[0], ['database', 'workerHost'], () => ({
      registryName: `${name}images`, ingressIdentityName: `${name}-ingress`, roleAssignmentName: manifest.ingressRoles[0] })),
    step('ingressStorage', 'document-ingress-storage-grant', s.i.deployments[1], ['data'], () => ({
      accountName: `${name}docs`, ingressIdentityName: `${name}-ingress`, roleAssignmentName: manifest.ingressRoles[1] })),
    step('scannerApp', 'scanner-app', s.c.deployments[1], ['scannerHost'], (results, images) => ({ ...common,
      environmentId: output(results, 'scannerHost', 'environmentId'), imageReference: image(images, 'scanner'),
      registryHost: output(results, 'workerHost', 'registryHost'), publicIngress: true })),
    step('scannerAuth', 'scanner-auth', s.c.deployments[2], ['scannerApp'], () => ({
      scannerName: `${name}-scanner`, tenantId: config.tenantId, scannerAudience: config.scannerAudience,
      workerIdentityName: `${name}-worker` })),
    step('workerApp', 'worker-app', s.w.deployments[1], ['database', 'data', 'search', 'failures', 'scannerAuth', ...(s.keyVault ? ['keyVault'] : [])], (results, images) => ({
      ...common, imageReference: image(images, 'worker'), applicationSettings: settings(results, 'worker') })),
    step('ingressApp', 'document-ingress-app', s.i.deployments[2], ['workerApp', 'ingressRegistry', 'ingressStorage'], (results, images) => ({
      ...common, environmentId: output(results, 'scannerHost', 'environmentId'), imageReference: image(images, 'ingress'),
      registryHost: output(results, 'workerHost', 'registryHost'), publicIngress: true, applicationSettings: settings(results, 'ingress') })),
    step('ingressAuth', 'document-ingress-auth', s.i.deployments[3], ['ingressApp'], () => ({
      ingressName: `${name}-ingress`, tenantId: config.tenantId, apiAudience: config.apiAudience,
      allowedClientId: config.allowedClientId, allowedPrincipalId: config.allowedPrincipalId })),
    step('events', 'document-events', s.d.deployments[1], ['workerApp', 'ingressAuth'], () => ({
      accountName: `${name}docs`, workerName: `${name}-worker`, topicName: `${name}-documents`,
      deadLetterRoleName: manifest.documentRoles[2], location: config.location })),
    step('diagnostic', 'document-diagnostic', s.d.deployments[2], ['events'], () => ({
      accountName: `${name}docs`, workerName: `${name}-worker`, topicName: `${name}-documents` })),
  ];
}
