import { readFileSync } from 'node:fs';

/** GlobalStack version, read from the root package manifest. */
export const globalstackVersion = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version;
