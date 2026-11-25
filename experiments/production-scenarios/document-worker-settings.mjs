import assert from 'node:assert/strict';

// Reuse the unchanged worker template and all original settings. A nonce is
// operator configuration used to request a real process replacement on both
// targets; the application never branches on it.
export function documentWorkerSettings({ originalParameters, searchIndex, restartNonce }) {
  assert.match(searchIndex, /^[a-z0-9][a-z0-9_-]{1,127}$/);
  if (restartNonce !== undefined) assert.match(restartNonce, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
  const parameters = structuredClone(originalParameters);
  const settings = parameters.applicationSettings?.value;
  assert.ok(Array.isArray(settings));
  assert.equal(new Set(settings.map(item => item.name)).size, settings.length, 'Worker settings must be unique');
  assert.ok(settings.every(item => typeof item.name === 'string' && typeof item.value === 'string'));
  assert.equal(settings.filter(item => item.name === 'SEARCH_INDEX').length, 1);
  assert.ok(!settings.some(item => item.name === 'DOCUMENT_PUBLICATION_RESTART_NONCE'), 'Original settings contain a test restart nonce');
  settings.find(item => item.name === 'SEARCH_INDEX').value = searchIndex;
  if (restartNonce !== undefined) settings.push({ name: 'DOCUMENT_PUBLICATION_RESTART_NONCE', value: restartNonce });
  return parameters;
}

export function documentWorkerDatabaseSettings({ originalParameters, database }) {
  assert.ok(database === 'documents' || /^missing_[a-f0-9]{12}$/.test(database));
  const parameters = structuredClone(originalParameters), settings = parameters.applicationSettings?.value;
  assert.ok(Array.isArray(settings) && settings.every(item => typeof item.name === 'string' && typeof item.value === 'string'));
  assert.equal(new Set(settings.map(item => item.name)).size, settings.length);
  assert.equal(settings.filter(item => item.name === 'DB_NAME').length, 1);
  settings.find(item => item.name === 'DB_NAME').value = database;
  return parameters;
}
