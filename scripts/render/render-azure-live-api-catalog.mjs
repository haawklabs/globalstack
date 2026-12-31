import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { workspaceRoot } from '../../packages/workspace-utils/src/index.mjs';
import { buildAzureLiveApiCatalog } from '../../packages/core/src/azure-live-api-catalog.mjs';

const root = workspaceRoot(import.meta.url);
const outRoot = join(root, 'docs', 'conformance');

await mkdir(outRoot, { recursive: true });
const catalog = buildAzureLiveApiCatalog();
await writeFile(join(outRoot, 'azure-live-api-catalog.json'), `${JSON.stringify(catalog, null, 2)}\n`);

console.log(`Rendered ${catalog._meta.callCount} candidate Azure API calls to ${outRoot}`);
