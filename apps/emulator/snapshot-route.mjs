import { maxStateBytes } from '../../packages/azure-control-plane/src/state-endpoint.mjs';
import { namedSnapshots } from './runtime-snapshots.mjs';

const route = /^\/_globalstack\/snapshots(?:\/([^/]+)(\/restore)?)?$/;
const failure = (status, code, message) => ({ status, body: { error: { code, message } } });

/**
 * Serves the named snapshots of `globalstack snapshot` on the management API. `closed` is set with the grader interface on,
 * which has snapshots of its own. `restore(data, socket)` replaces the running state and leaves that one connection open.
 */
export function snapshotRoute({ closed, capture, restore, notCaptured, notReset }) {
  const saved = namedSnapshots({ limit: 16, maxBytes: maxStateBytes, capture });
  let restoring = false;
  return async ({ req, method, pathname }) => {
    const [matched, name, restores] = route.exec(pathname) ?? [];
    if (!matched) return null;
    if (closed) return failure(403, 'AdministrativeRouteDisabled', 'The grader interface is on. Use its snapshots instead.');
    const allowed = restores ? ['POST'] : name === undefined ? ['GET'] : ['PUT', 'DELETE'];
    if (!allowed.includes(method)) return { ...failure(405, 'MethodNotAllowed', `Use ${allowed.join(' or ')}.`), headers: { allow: allowed.join(', ') } };
    if (name === undefined) return { status: 200, body: saved.list() };
    const unusable = saved.refusal(name, { exists: method !== 'PUT' });
    if (unusable) return failure(unusable.status, unusable.code, unusable.message);
    if (method === 'DELETE') return { status: 200, body: saved.delete(name) };
    if (restoring) return failure(409, 'RestoreInProgress', 'A restore is in progress. Send the request again when it has answered.');
    if (method === 'PUT') {
      const { refused, ...result } = saved.save(name);
      return refused ? failure(refused.status, refused.code, refused.message) : { status: result.replaced ? 200 : 201, body: result };
    }
    restoring = true;
    const snapshot = saved.get(name);
    try {
      const { warnings } = await restore(snapshot.data, req.socket);
      return { status: 200, headers: { connection: 'close' }, body: { restored: name, resources: snapshot.resources, notCaptured: notCaptured(),
        warnings: [...snapshot.warnings, ...warnings, ...notReset().map(store => `Not restored: ${store}`)] } };
    } catch (error) {
      console.error(`[globalstack] snapshot restore failed: ${error.message}`);
      return failure(500, 'RestoreFailed', `The restore did not finish, and nothing was changed: ${error.message}`);
    } finally { restoring = false; }
  };
}
