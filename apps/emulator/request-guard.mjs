import { endFailedRequest, reportHandlerFailure } from '../../packages/core/src/handler-failure.mjs';

// The one place where a request that cannot be served, or a handler that failed, is judged.
//
// A target `new URL` cannot read, such as `//[`, is answered here: handlers parse the target and would throw.
//
// A client that leaves in the middle of its request body makes the handler's body read fail. That is the client's doing,
// so it must not end the process. It is recognised by identity: the error is the one Node put on this request
// (`req.errored`) when the connection went away. An error that only looks the same, such as a backend socket reset
// in a proxying handler, is another object and counts as a failure, as does every other one.
//
// A failure ends its request with a 500 and a line on stderr. With `rethrow` it is thrown on, for the grader, which ties it
// to the request it recorded. Without the grader the process would otherwise end on it.
//
// While `replacing()` holds, a write would be lost with the state it changes, so it is refused. The snapshot routes answer for themselves.
//
// With a request gate, the handler runs once the gate has the whole request body.

export function guardRequests(server, gate = null, { listener = null, rethrow = false, replacing = () => false } = {}) {
  const [handler] = server.listeners('request');
  if (!handler) return;
  server.off('request', handler);
  server.on('request', function guarded(req, res) {
    if (!URL.canParse(req.url ?? '', 'http://localhost')) {
      const body = JSON.stringify({ error: { code: 'InvalidRequestTarget', message: 'The request target is not a valid path.' } });
      return void res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), connection: 'close' }).end(body);
    }
    if (replacing() && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !/^\/_globalstack\/snapshots\/[^/?\\]+(?:\/restore)?(?:\?|$)/.test(req.url)) {
      const body = JSON.stringify({ error: { code: 'RestoreInProgress', message: 'The state is being replaced. Send the request again.' } });
      return void res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), 'retry-after': '1', connection: 'close' }).end(body);
    }
    // When a handler destroys the response itself, the same error appears; that is not read as the client leaving.
    // A handler that destroys the socket directly is not told apart, so none may do that and then read the body.
    let endedHere = false;
    const destroy = res.destroy;
    // Only while the exchange is live: Node also calls destroy on a response whose connection has already gone.
    res.destroy = function destroyedHere(...args) { if (!this.destroyed && !req.socket.destroyed) endedHere = true; return destroy.apply(this, args); };
    // A response queued behind an unfinished one on the same connection never owned the socket, so Node does not destroy it.
    const clientLeft = error => !endedHere && error !== null && error === req.errored && error.code === 'ECONNRESET' && error.message === 'aborted'
      && req.aborted && (res.destroyed || (res.socket === null && req.socket.destroyed));
    if (!rethrow) req.handlerFailed = error => reportHandlerFailure({ listener }, error);
    const failed = error => {
      if (clientLeft(error)) return;
      if (rethrow) throw error;
      req.handlerFailed(error);
      // The answer was finished before the failure.
      if (res.writableEnded) return;
      endFailedRequest(req, res, () => {
        const body = JSON.stringify({ error: { code: 'InternalError', message: 'The request could not be completed.' } });
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) }).end(body);
      });
    };
    let result;
    const run = () => handler.call(this, req, res);
    try { result = gate ? gate.handle(req, res, run) : run(); } catch (error) { return failed(error); }
    // Returned, so that the grader can tie a failure to this request.
    return result === null || result === undefined ? undefined : Promise.resolve(result).catch(failed);
  });
}
