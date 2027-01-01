import { createRequire } from 'node:module';

// Synchronous, so a caller that attaches stream listeners or picks a dispatcher does so in the same tick as before.
const require = createRequire(import.meta.url);

const builtinDispatcher = Symbol.for('undici.globalDispatcher.1');
/** Loading undici replaces the dispatcher of Node's own `fetch`, which then refuses a request with a body. It is put back. */
export function loadUndici() {
  const before = globalThis[builtinDispatcher];
  try {
    return require('undici');
  } finally {
    if (globalThis[builtinDispatcher] !== before) globalThis[builtinDispatcher] = before;
  }
}
export const loadYaml = () => require('yaml');
