import { isDeferredArmReference } from './server-support.mjs';

function failure(code, message, wrapper = 'ValidationForResourceFailed') {
  return { code: wrapper, message: 'Container App validation failed.', details: [{ code, message }] };
}

// ARM preflight has different error envelopes from a direct PUT.
export function validateContainerAppDeployment(properties, putError) {
  if (properties == null) return putError;
  const { configuration, template } = properties;
  const environment = properties.managedEnvironmentId || properties.environmentId;
  if (!environment) return failure('ContainerAppMustContainOneEnv', 'Specify an environment for the container app.');
  if ([properties.managedEnvironmentId, properties.environmentId].some(id => id != null && typeof id !== 'string' && !isDeferredArmReference(id))
    || (!isDeferredArmReference(environment) && !/^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/[^/]+\/[^/]+\/[^/]+$/i.test(environment))) {
    return failure('InvalidEnvironmentId', 'Specify a resource ID for the environment.');
  }
  if (properties.environmentId && !isDeferredArmReference(properties.environmentId) && !isDeferredArmReference(environment)
    && properties.environmentId.toLowerCase() !== environment.toLowerCase()) return failure('InvalidEnvironmentId', 'Specify one environment.');
  const containers = template?.containers;
  if (containers == null) {
    return failure('ContainerAppCreateMustContainContainer', 'Provide a container template.', 'ValidationForMultipleResourcesFailed');
  }
  if (!Array.isArray(containers)) return failure('ContainerAppInvalidSchema', 'Containers must be an array.');
  if (!containers.length) return failure('ContainerAppInvalidResourceTotal', 'The container list cannot be empty.');
  for (const container of containers) {
    const image = container?.image;
    if (isDeferredArmReference(image)) continue;
    if (!image) return failure('ContainerAppImageRequired', 'Specify an image for each container.');
    if (typeof image !== 'string' || !image.trim()) {
      return failure('ContainerAppInvalidImageFormat', 'Specify a valid container image.');
    }
  }
  const mode = configuration?.activeRevisionsMode;
  if (mode != null && !isDeferredArmReference(mode)) {
    const value = String(mode).toLowerCase();
    if (!['single', 'multiple', 'labels'].includes(value)) {
      return failure('ContainerAppInvalidSchema', 'Invalid active revisions mode.');
    }
    if (value === 'labels' && !configuration.targetLabel) {
      return failure('ContainerAppLabelsModeTargetLabelRequired', 'Labels mode requires a target label.');
    }
  }
  const port = configuration?.ingress?.targetPort;
  if (port != null && !isDeferredArmReference(port) && (!Number.isInteger(port) || port < 0 || port > 65535)) {
    return failure('ContainerAppInvalidIngressTargetPort', 'The ingress target port must be between 0 and 65535.');
  }
  if (putError?.code === 'InvalidParameterValue' && template.scale) {
    return failure('ContainerAppInvalidScaleSpec', putError.message);
  }
  return putError;
}
