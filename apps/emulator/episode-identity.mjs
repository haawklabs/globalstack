// Trust consumers need both authorities before serving traffic.
export function canDeferIdentity({ initial, grader, workloads, env }) {
  return !initial && Boolean(grader) && !workloads &&
    env.GLOBALSTACK_ENTRA_DATA_PLANE_TRUST !== 'true' && env.GLOBALSTACK_ROLE_CHECKS !== 'true' &&
    (env.GLOBALSTACK_GRADER_DEFER_IDENTITY ?? '1') === '1';
}

// One instance per authority per world. A reset must drain even a partially
// initialized authority before the next world accepts requests.
export function episodeIdentity(create) {
  let pending, closed = false;
  function get() {
    if (closed) throw new Error('Identity service closed');
    pending ??= Promise.resolve().then(create).catch(error => {
      pending = undefined;
      throw error;
    });
    return pending;
  }

  function handler(makeHandler) {
    let dispatch;
    return async (req, res) => {
      try {
        if (closed || res.destroyed) return res.destroy();
        const service = await get();
        if (closed || res.destroyed || req.aborted) return res.destroy();
        dispatch ??= makeHandler(service);
        await dispatch(req, res);
      } catch {
        if (closed || res.destroyed || res.headersSent) return res.destroy();
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Internal error' }));
      }
    };
  }

  async function dispose() {
    if (closed) return;
    closed = true;
    const service = await pending?.catch(() => undefined);
    pending = undefined;
    service?.dispose();
  }
  return { get, handler, dispose };
}
