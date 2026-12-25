// The one place where a request that cannot be served, or a handler that failed, is judged.
//
// A target `new URL` cannot read, such as `//[`, is answered here: handlers parse the target and would throw.
//
// A client that leaves in the middle of its request body makes the handler's body read fail. That is the client's doing,
// so it must not end the process. It is recognised by identity: the error is the one Node put on this request
// (`req.errored`) when the connection went away. An error that only looks the same, such as a backend socket reset
// in a proxying handler, is another object and stays fatal, as does every other failure.
export function guardRequests(server) {
  const [handler] = server.listeners('request');
  if (!handler) return;
  server.off('request', handler);
  server.on('request', function guarded(req, res) {
    if (!URL.canParse(req.url ?? '', 'http://localhost')) {
      const body = JSON.stringify({ error: { code: 'InvalidRequestTarget', message: 'The request target is not a valid path.' } });
      return void res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), connection: 'close' }).end(body);
    }
    // When the emulator ends the exchange itself, the same error appears; that is never read as the client leaving.
    let endedHere = false;
    const destroy = res.destroy;
    res.destroy = function destroyedHere(...args) { endedHere = true; return destroy.apply(this, args); };
    const clientLeft = error => !endedHere && error !== null && error === req.errored && error.code === 'ECONNRESET' && error.message === 'aborted'
      && req.aborted && res.destroyed;
    let result;
    try { result = handler.call(this, req, res); } catch (error) { if (!clientLeft(error)) throw error; return undefined; }
    // Thrown again from here, any other failure is an unhandled rejection, which the crash record reports.
    if (typeof result?.then === 'function') result.then(undefined, error => { if (!clientLeft(error)) throw error; });
    return result;
  });
}
