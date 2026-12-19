import assert from 'node:assert/strict';
import { readdir, readFile, writeFile } from 'node:fs/promises';

// Historical snapshots are partial. Preserve Azure's list order and casing.
// Keep the data separate from the status, error text, and request being tested.
const root = new URL('../../fixtures/azure-captures/', import.meta.url);
const snapshots = {};
for (const name of (await readdir(root)).filter(n => n.endsWith('.json')).sort()) {
  const capture = JSON.parse(await readFile(new URL(name, root), 'utf8'));
  const error = capture.response.body?.error;
  if (!['NoRegisteredProviderFound', 'InvalidResourceType'].includes(error?.code)) continue;
  const date = capture.capturedAt.slice(0, 10);
  const types = snapshots[date] ??= {};
  const versions = /supported api-versions are '([^']+)'/.exec(error.message);
  const locations = /supported locations are '([^']+)'/.exec(error.message);
  const type = /(?:for type|resource type) '([^']+)'/.exec(error.message);
  assert.ok(versions && type, name);
  const namespace = capture.resourceType.split('/')[0];
  const key = `${namespace}/${type[1]}`.toLowerCase();
  const entry = { namespace, resourceType: type[1], apiVersions: versions[1].split(/, */),
    ...(locations ? { locations: locations[1].split(/, */) } : {}) };
  if (types[key]) assert.deepEqual(types[key], entry, key);
  types[key] = entry;
}
const text = JSON.stringify(snapshots, null, 2).replace(/\[\n\s+("[^\]]*?")\n\s+\]/g, (_, items) => '[' + items.replace(/,\n\s+/g, ', ') + ']');
const file = new URL('../local-expectations/azure-provider-snapshots.json', root);
if (process.argv.includes('--check')) assert.equal(await readFile(file, 'utf8'), text + '\n');
else await writeFile(file, text + '\n');
