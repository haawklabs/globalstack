import { readFileSync } from 'node:fs';

let entries;
/** Every known error code with its cause and fix. Read on first use, so that starting the emulator does not pay for it. */
export const errorCatalog = () => entries ??= JSON.parse(readFileSync(new URL('./error-catalog.json', import.meta.url), 'utf8'));
