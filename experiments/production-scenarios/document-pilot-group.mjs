import assert from 'node:assert/strict';

export function assertDocumentPilotGroup(name) {
  assert.equal(typeof name, 'string');
  assert.match(name, /^gs-conformance-pilot(?:-[a-f0-9]{8})?$/, 'Use an explicitly prepared document-pilot group');
  return name;
}

export function assertDocumentPilotGroupOwnership(name, resource) {
  assertDocumentPilotGroup(name);
  if (name === 'gs-conformance-pilot') return;
  const setup = name.slice(-8);
  assert.equal(resource?.tags?.purpose, 'globalstack-document-conformance');
  assert.equal(resource?.tags?.operatorSetup, setup, 'Fresh group operator setup tag differs');
}

export function assertDocumentPilotLocation(location) {
  assert.ok(['westus2', 'eastus2', 'westus3', 'westcentralus', 'australiaeast'].includes(location), 'The paired pilot supports only explicitly reviewed workload regions');
  return location;
}
