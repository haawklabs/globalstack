import { isSecret } from '../../core/src/local-keys.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { parseState, restoreState, serializeState, StateFormatError } from '../../core/src/state-format.mjs';
import { parseProviderRoute } from './server-support.mjs';

export const statePath = '/_globalstack/state';
export const checkPath = '/_globalstack/check';
export const maxStateBytes = 256 * 1024 * 1024;
const depth = resource => resource.id.split('/').length;

async function readText(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxStateBytes) throw new StateFormatError('StateFileTooLarge', 'The state document exceeds the 256 MiB limit.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** A warning for each stored resource group whose name holds a slash, which earlier versions accepted and no request path can name. */
export function unaddressableGroups(store) {
  return [...store.resourceGroups.values()].filter(group => String(group.name).includes('/'))
    .map(group => `Resource group '${group.name}' was loaded, but no request can name it, because its name holds a slash. Rename it in the state file, or reset the state.`);
}

/** Replaces the store with a checked state document and keeps the local runtime in step: removed resources are unregistered, loaded ones registered. */
export async function replaceState({ store, document, onResourcePut, onResourceDelete, contents = null }) {
  store.stateReplacements = (store.stateReplacements ?? 0) + 1;
  try {
    const warnings = [];
    const notify = async (hook, resource, extra = {}) => {
      const providerRoute = parseProviderRoute(resource.id);
      if (!providerRoute || typeof hook !== 'function') return;
      try { await hook({ store, providerRoute, resourceType: resource.type, resource: structuredClone(resource), ...extra }); }
      catch (error) { warnings.push(`${resource.id}: ${error.message}`); }
    };
    for (const resource of [...store.resources.values()].sort((a, b) => depth(b) - depth(a))) await notify(onResourceDelete, resource, { replacingState: true });
    restoreState(store, document);
    warnings.push(...unaddressableGroups(store));
    for (const resource of [...store.resources.values()].sort((a, b) => depth(a) - depth(b))) await notify(onResourcePut, resource, { body: resource, apiVersion: resource.apiVersion });
    contents?.import(document.dataPlanes);
    return { resourceGroups: store.resourceGroups.size, resources: store.resources.size, warnings };
  } finally {
    store.stateReplacements--;
  }
}

/** True when a request carries the token of the local administrator. */
export function presentsLocalToken(req, accessToken, publicToken = 'globalstack-local-token') {
  const presented = String(req.headers.authorization ?? '').match(/^Bearer[ \t]+(\S+)$/i)?.[1];
  return isSecret(presented, accessToken) || isSecret(presented, publicToken);
}

/**
 * Serves GET (export), PUT (import) and DELETE (reset) on /_globalstack/state. Returns null for other paths.
 * The document can hold secrets, so the local access token is required.
 */
export async function handleStateRequest({ req, method, pathname, store, accessToken, publicToken, generator, onResourcePut, onResourceDelete, contents = null }) {
  if (pathname !== statePath) return null;
  if (!presentsLocalToken(req, accessToken, publicToken)) {
    return { status: 401, body: { error: { code: 'InvalidAuthenticationToken', message: 'The state endpoint requires the local access token.' } } };
  }
  if (method === 'GET') return { status: 200, body: serializeState(store, { generator, dataPlanes: contents?.export() ?? null }) };
  if (method === 'DELETE') {
    const empty = serializeState(new ResourceStore({ subscriptionId: store.subscriptionId }));
    return { status: 200, body: await replaceState({ store, document: empty, onResourcePut, onResourceDelete, contents }) };
  }
  if (method === 'PUT') {
    let document;
    try { document = parseState(await readText(req)); }
    catch (error) {
      if (!(error instanceof StateFormatError)) throw error;
      return { status: error.code === 'StateFileTooLarge' ? 413 : 400, body: { error: { code: error.code, message: error.message } } };
    }
    return { status: 200, body: await replaceState({ store, document, onResourcePut, onResourceDelete, contents }) };
  }
  return { status: 405, body: { error: { code: 'MethodNotAllowed', message: 'The state endpoint supports GET, PUT and DELETE.' } } };
}
