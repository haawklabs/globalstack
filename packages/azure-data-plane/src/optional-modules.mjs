import { createRequire } from 'node:module';

// Synchronous, so a caller that attaches stream listeners or picks a dispatcher does so in the same tick as before.
const require = createRequire(import.meta.url);

export const loadUndici = () => require('undici');
export const loadYaml = () => require('yaml');
