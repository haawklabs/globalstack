import { isDeferredArmReference } from './server-support.mjs';
import { capturedProviderValidation } from './provider-validation.mjs';
import { validateAgainstProviderMetadata } from './provider-metadata.mjs';

const clusterType = 'Microsoft.ContainerService/managedClusters';
const deferred = value => isDeferredArmReference(value) || (typeof value === 'string' && /^\[(?!\[).*\]$/s.test(value.trim()));

export function isAksPreflight(type, version) {
  return version === '2024-10-01' && type.toLowerCase() === clusterType.toLowerCase();
}

// Reuse the PUT constraints, translating only the errors observed on deployment validation.
export function aksPreflight(route, operation, providerFailure) {
  const { body, apiVersion } = operation;
  const providerRoute = { ...route, providerNamespace: 'Microsoft.ContainerService', typePath: 'managedClusters/' + route.typePath.split('/')[1] };
  const metadata = validateAgainstProviderMetadata({ method: 'PUT', providerRoute, apiVersion, body });
  if (metadata) return metadata;
  const properties = body.properties ?? {};
  const pools = properties.agentPoolProfiles;
  if (Array.isArray(pools) && pools.length && pools.every(pool => pool?.mode === 'User')) {
    return providerFailure({ code: 'MustDefineAtLeastOneSystemPool', message: 'At least one system node pool is required.' });
  }
  // PUT checks the version format and compares pool versions to the control
  // plane (defaulting to 1.29.2). Neither check can run before reference() resolves.
  const version = properties.kubernetesVersion;
  let validationBody = body;
  if (deferred(version)) {
    const known = { ...properties };
    delete known.kubernetesVersion;
    if (Array.isArray(pools)) {
      known.agentPoolProfiles = pools.map(pool => pool?.orchestratorVersion ? { ...pool, orchestratorVersion: undefined } : pool);
    }
    validationBody = { ...body, properties: known };
  }
  const rejected = capturedProviderValidation({ method: 'PUT', resourceType: clusterType, providerRoute, body: validationBody });
  if (rejected) {
    const error = rejected.body.error ?? rejected.body;
    if (['InvalidDnsPrefix', 'InvalidAgentPoolName', 'InvalidAgentPoolCount'].includes(error.code)) {
      return providerFailure({ ...error, code: 'InvalidParameter' });
    }
    if (['InvalidIdentityValues', 'InvalidKubernetesVersion'].includes(error.code)) {
      return providerFailure({ ...error, code: 'BadRequest' });
    }
    return providerFailure(error);
  }
  if (version && !deferred(version)) {
    // Minor aliases have a different grammar from explicit patch versions.
    // Supported minors and patches depend on the region and release channel.
    const [major, minor, patch] = String(version).split('.').map(Number);
    if (patch === undefined && minor > 99) return providerFailure({ code: 'BadRequest', message: 'Invalid Kubernetes minor version.' });
    if (major !== 1 || minor < 0 || minor > 99) return providerFailure({ code: 'K8sVersionNotSupported', message: 'Unsupported Kubernetes version.' });
  }
  const plugin = properties.networkProfile?.networkPlugin;
  if (plugin && !deferred(plugin) && !/^(azure|kubenet|none)$/i.test(plugin)) {
    return providerFailure({ code: 'UnknownNetworkPlugin', message: 'Unknown AKS network plugin.' });
  }
  return null;
}
