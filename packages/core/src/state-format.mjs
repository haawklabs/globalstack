/** Name and version of the on-disk state document. Bump the version on any change an older reader cannot ignore. */
export const stateFormat = 'globalstack-state';
export const stateFormatVersion = 1;

const sections = ['resourceGroups', 'resources', 'deployments', 'deploymentOperations', 'searchKeys', 'deletedVaults'];

/** Error raised for a state document this version cannot load. `code` says why. */
export class StateFormatError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'StateFormatError';
    this.code = code;
  }
}

/**
 * Builds the state document for a resource store: control-plane records only.
 * Running operations, request history and data-plane contents are not part of it.
 */
export function serializeState(store, { savedAt = new Date().toISOString(), generator = null } = {}) {
  const document = { format: stateFormat, version: stateFormatVersion, savedAt, ...(generator ? { generator } : {}), subscriptionId: store.subscriptionId };
  for (const section of sections) document[section] = [...store[section].entries()].map(([key, value]) => ({ key, value }));
  return document;
}

/** Parses and checks a state document given as JSON text or an object. Throws StateFormatError. */
export function parseState(input) {
  let document = input;
  if (typeof input === 'string') {
    try { document = JSON.parse(input); }
    catch (error) { throw new StateFormatError('InvalidStateFile', `The state file is not valid JSON: ${error.message}`); }
  }
  if (document === null || typeof document !== 'object' || Array.isArray(document) || document.format !== stateFormat) {
    throw new StateFormatError('InvalidStateFile', `The state file is not a ${stateFormat} document.`);
  }
  if (!Number.isInteger(document.version) || document.version < 1) {
    throw new StateFormatError('InvalidStateFile', 'The state file has no valid format version.');
  }
  if (document.version > stateFormatVersion) {
    throw new StateFormatError('UnsupportedStateVersion',
      `The state file uses format version ${document.version}; this GlobalStack reads up to version ${stateFormatVersion}. Use a newer GlobalStack or reset the state directory.`);
  }
  for (const section of sections) {
    const entries = document[section] ?? [];
    if (!Array.isArray(entries) || entries.some(entry => entry === null || typeof entry !== 'object' || typeof entry.key !== 'string' || !('value' in entry))) {
      throw new StateFormatError('InvalidStateFile', `The state file section '${section}' is not a list of { key, value } entries.`);
    }
  }
  return document;
}

/** Replaces the contents of a resource store with a parsed state document. */
export function restoreState(store, input) {
  const document = parseState(input);
  for (const section of sections) {
    store[section].clear();
    for (const { key, value } of document[section] ?? []) store[section].set(key, structuredClone(value));
  }
  store.asyncOperations.clear();
  store.calls.length = 0;
  store.resetWebGenerations();
  return document;
}
