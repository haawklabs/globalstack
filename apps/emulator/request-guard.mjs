// The one place where a request that cannot be served, or a handler that failed, is judged.
//
// A target `new URL` cannot read, such as `//[`, is answered here: handlers parse the target and would throw.
//
// A client that leaves in the middle of its request body makes the handler's body read fail. That is the client's doing,
// so it must not end the process. It is recognised by identity: the error is the one Node put on this request
// (`req.errored`) when the connection went away. An error that only looks the same, such as a backend socket reset
// in a proxying handler, is another object and stays fatal, as does every other failure.
//
// With a request gate, the handler runs once the gate has the whole request body.
export function guardRequests(server, gate = null) {
  const [handler] = server.listeners('request');
  if (!handler) return;
  server.off('request', handler);
  server.on('request', function guarded(req, res) {
    if (!URL.canParse(req.url ?? '', 'http://localhost')) {
      const body = JSON.stringify({ error: { code: 'InvalidRequestTarget', message: 'The request target is not a valid path.' } });
      return void res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), connection: 'close' }).end(body);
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
    let result;
    const run = () => handler.call(this, req, res);
    try { result = gate ? gate.handle(req, res, run) : run(); } catch (error) { if (!clientLeft(error)) throw error; return undefined; }
    // Returned, so that the grader can tie a failure to this request. Without a grader nothing handles the promise, and
    // any other failure is an unhandled rejection, which the crash record reports.
    return result === null || result === undefined ? undefined : Promise.resolve(result).catch(error => { if (!clientLeft(error)) throw error; });
  });
}
