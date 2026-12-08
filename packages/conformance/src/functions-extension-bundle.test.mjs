import assert from 'node:assert/strict';
import test from 'node:test';
import { extensionBundleProblem, extensionBundleRangeIncludes } from '../../azure-data-plane/src/docker-functions-provisioner.mjs';

const id = 'Microsoft.Azure.Functions.ExtensionBundle';

test('extension bundle ranges follow interval notation', () => {
  assert.equal(extensionBundleRangeIncludes('[4.*, 5.0.0)', '4.41.4'), true);
  assert.equal(extensionBundleRangeIncludes('[4.*, 5.0.0)', '5.0.0'), false);
  assert.equal(extensionBundleRangeIncludes('[4.*, 5.0.0)', '3.9.0'), false);
  assert.equal(extensionBundleRangeIncludes('[4.41.1, 4.41.2)', '4.41.1'), true);
  assert.equal(extensionBundleRangeIncludes('[4.41.1, 4.41.2)', '4.41.4'), false);
  assert.equal(extensionBundleRangeIncludes('(4.41.1, 4.41.4]', '4.41.1'), false);
  assert.equal(extensionBundleRangeIncludes('(4.41.1, 4.41.4]', '4.41.4'), true);
  assert.equal(extensionBundleRangeIncludes('[4.0.0, )', '9.0.0'), true);
  assert.equal(extensionBundleRangeIncludes('4.10.0', '4.41.4'), true);
  assert.equal(extensionBundleRangeIncludes('4.10.0', '4.9.9'), false);
  assert.equal(extensionBundleRangeIncludes('[x, 5.0.0)', '4.41.4'), false);
  assert.equal(extensionBundleRangeIncludes('[4.*, 5.0.0)', 'latest'), false);
});

test('a bundle range the image cannot satisfy is reported before the host times out', () => {
  const found = { id, version: '[4.41.1, 4.41.2)', versions: ['4.41.4'] };
  assert.match(extensionBundleProblem(found), /^extension bundle Microsoft\.Azure\.Functions\.ExtensionBundle \[4\.41\.1, 4\.41\.2\) is not in the image \(it has 4\.41\.4\)/);
  assert.match(extensionBundleProblem({ ...found, versions: [] }), /it has none/);
  assert.equal(extensionBundleProblem({ ...found, versions: ['4.41.1', '4.41.4'] }), null);
});

test('the bundle check stays out of the way when the host can decide', () => {
  const found = { id, version: '[4.41.1, 4.41.2)', versions: ['4.41.4'] };
  assert.equal(extensionBundleProblem(null), null);
  assert.equal(extensionBundleProblem({}), null);
  assert.equal(extensionBundleProblem({ id, versions: ['4.41.4'] }), null);
  assert.equal(extensionBundleProblem(found, { AzureFunctionsJobHost__extensionBundle__downloadPath: '/bundles' }), null);
  assert.equal(extensionBundleProblem(found, { azurefunctionsjobhost__extensionbundle__version: '[4.*, 5.0.0)' }), null);
  assert.match(extensionBundleProblem({ ...found, version: '[4.*, 5.0.0)' }, { AzureFunctionsJobHost__extensionBundle__version: '[4.41.1, 4.41.2)' }), /4\.41\.1/);
});
