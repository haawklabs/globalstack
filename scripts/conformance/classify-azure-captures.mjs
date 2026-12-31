import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { workspaceRoot } from '../../packages/workspace-utils/src/index.mjs';
import { classifyAzureCapture } from '../../packages/conformance/src/azure-capture-classification.mjs';

const root = workspaceRoot(import.meta.url);
const fixtureRoot = join(root, 'fixtures', 'azure-captures');

const entries = await readdir(fixtureRoot).catch(() => []);
let count = 0;
for (const entry of entries.filter(name => name.endsWith('.json')).sort()) {
  const path = join(fixtureRoot, entry);
  const fixture = JSON.parse(await readFile(path, 'utf8'));
  const classification = classifyAzureCapture(fixture);
  fixture.globalstack = {
    ...(fixture.globalstack ?? {}),
    validationDepth: classification.depth,
    cloudValidated: classification.cloudValidated,
    providerRegistered: classification.providerRegistered,
    caveat: classification.caveat,
  };
  await writeFile(path, `${JSON.stringify(fixture, null, 2)}\n`);
  count += 1;
}

console.log(`Classified ${count} Azure captures`);
