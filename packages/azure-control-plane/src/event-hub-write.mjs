function invalid(code, message) {
  return { status: 400, body: { error: { code, message } } };
}

const statuses = new Set(['Active', 'Disabled', 'Restoring', 'SendDisabled', 'ReceiveDisabled',
  'Creating', 'Deleting', 'Renaming', 'Unknown']);

// Standard namespaces have fixed partition counts. An omitted count on a PUT
// uses the creation default, which can itself imply an invalid resize.
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function standardEventHubWrite(body, existing) {
  if (!plain(body) || (body.properties != null && !plain(body.properties))) {
    return invalid('RequestJsonDeserializationFailure', 'The event hub request body is invalid.');
  }
  const properties = { partitionCount: 4, messageRetentionInDays: 7, ...body.properties };
  const { partitionCount, messageRetentionInDays, status } = properties;
  if (status !== undefined && !statuses.has(status)) {
    return invalid('RequestJsonDeserializationFailure', 'The event hub status is invalid.');
  }
  if (!Number.isInteger(partitionCount) || !Number.isInteger(messageRetentionInDays)) {
    return invalid('BadRequest', 'Partition count and retention must be integers.');
  }
  if (partitionCount < 1) {
    return invalid('InvalidResourceDefinitionBadRequest', 'The partition count must be positive.');
  }
  if (partitionCount > 32 || (existing?.partitionCount != null && existing.partitionCount !== partitionCount)) {
    return invalid('MessagingGatewayBadRequest', 'The partition count is invalid for this Standard event hub.');
  }
  if (messageRetentionInDays < 1 || messageRetentionInDays > 7) {
    return invalid('MessagingGatewayBadRequest', 'Standard event hub retention must be between 1 and 7 days.');
  }
  return { body: { ...body, properties } };
}
