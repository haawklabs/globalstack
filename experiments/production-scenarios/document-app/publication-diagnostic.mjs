import { randomUUID } from 'node:crypto';

const workerIdentity = Object.freeze({ instanceId: randomUUID(), processId: process.pid,
  startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString() });

// Admin-only diagnostic mode observes the actual worker configuration and
// process identity. It never publishes a document or changes outbox state.
export function createPublicationDiagnostic({ env = process.env, identity = workerIdentity } = {}) {
  return async () => {
    if (typeof env.SEARCH_INDEX !== 'string' || !env.SEARCH_INDEX || env.SEARCH_INDEX.length > 128) {
      return { status: 502, jsonBody: { error: 'PublicationConfigurationUnavailable' } };
    }
    return { status: 200, jsonBody: { searchIndex: env.SEARCH_INDEX, worker: { ...identity } } };
  };
}
