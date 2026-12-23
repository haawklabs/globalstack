import { envelopedError } from './provider-validation-support.mjs';

const gateway = message => envelopedError(400, 'MessagingGatewayBadRequest', message);
const invalid = field => envelopedError(400, 'InvalidResourceDefinitionBadRequest', `${field} must be positive.`);
const malformed = field => envelopedError(400, 'RequestJsonDeserializationFailure', `Invalid value for ${field}.`);
const queueStates = new Set(['active', 'disabled', 'senddisabled', 'receivedisabled']);

// Compare elapsed time, so equivalent durations like PT300S and PT5M have the same limit.
function seconds(value) {
  if (typeof value !== 'string') return null;
  const match = /^P(?=\d|T\d)(?:(\d+)D)?(?:T(?=\d)(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(value);
  if (!match) return null;
  const [, days = 0, hours = 0, minutes = 0, rest = 0] = match;
  return days * 86400 + hours * 3600 + minutes * 60 + Number(rest);
}

export function validateBasicMessaging(resourceType, properties = {}) {
  if (resourceType === 'Microsoft.ServiceBus/namespaces/topics') return gateway('Topics require a Standard or Premium namespace.');
  if (resourceType !== 'Microsoft.ServiceBus/namespaces/queues' || !properties) return null;
  const p = properties;
  if (Number.isInteger(p.maxDeliveryCount) && p.maxDeliveryCount <= 0) return invalid('maxDeliveryCount');
  if (p.maxSizeInMegabytes != null && ![0, 1024, 2048, 3072, 4096, 5120].includes(p.maxSizeInMegabytes)) {
    return gateway('Basic queue size must be a whole number of GiB from 1 to 5, or zero for the default.');
  }
  for (const [field, limit] of [['lockDuration', 300], ['defaultMessageTimeToLive', 14 * 86400]]) {
    if (p[field] == null) continue;
    const duration = seconds(p[field]);
    if (duration === null) return malformed(field);
    if (duration === 0) return invalid(field);
    if (duration > limit) return gateway(`${field} exceeds the Basic queue limit of ${limit} seconds.`);
  }
  if (p.status != null && !queueStates.has(String(p.status).toLowerCase())) return malformed('status');
  if (p.requiresSession || p.requiresDuplicateDetection || p.enableExpress || p.autoDeleteOnIdle || p.forwardTo || p.forwardDeadLetteredMessagesTo) {
    return gateway('The requested queue feature is unavailable in a Basic namespace.');
  }
  return null;
}
