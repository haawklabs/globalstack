import assert from 'node:assert/strict';
import test from 'node:test';
import { assertDocumentPilotGroup, assertDocumentPilotGroupOwnership, assertDocumentPilotLocation } from './document-pilot-group.mjs';

test('pilot group selection accepts only the original or explicitly named fresh groups', () => {
  for (const name of ['gs-conformance-pilot', 'gs-conformance-pilot-a1b2c3d4']) assert.equal(assertDocumentPilotGroup(name), name);
  for (const name of ['production', 'gs-other', 'gs-conformance-pilot-ABCDEFGH', 'gs-conformance-pilot-123456789', '../gs-conformance-pilot', undefined]) {
    assert.throws(() => assertDocumentPilotGroup(name));
  }
});
test('a fresh name alone cannot establish operator ownership', () => {
  const name = 'gs-conformance-pilot-a1b2c3d4';
  assert.throws(() => assertDocumentPilotGroupOwnership(name, {}));
  assert.throws(() => assertDocumentPilotGroupOwnership(name, { tags: { purpose: 'globalstack-document-conformance', operatorSetup: 'other' } }));
  assertDocumentPilotGroupOwnership(name, { tags: { purpose: 'globalstack-document-conformance', operatorSetup: 'a1b2c3d4' } });
  assertDocumentPilotGroupOwnership('gs-conformance-pilot', {});
});

test('placement is explicit and restricted to reviewed regions', () => {
  for (const location of ['westus2', 'eastus2', 'westus3', 'westcentralus', 'australiaeast']) assert.equal(assertDocumentPilotLocation(location), location);
  for (const location of ['', 'eastus', 'East US 2', undefined]) assert.throws(() => assertDocumentPilotLocation(location));
});
