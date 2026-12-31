// One line of JSON, so that text an agent put into an error message cannot pass for a line of its own.
// Anything can be thrown, so reading it may throw too; the rest of the line is written all the same.
export function reportHandlerFailure(where, error) {
  const text = (read, length) => { try { return String(read()).slice(0, length); } catch { return null; } };
  const record = { ...where, message: text(() => error?.message ?? error, 1024), stack: text(() => error?.stack ?? '', 4096), at: new Date().toISOString() };
  console.error(`[globalstack] handler failed ${JSON.stringify(record)}`);
}

/** Ends a request whose handler failed. `answer` writes the 500 when nothing was sent; otherwise the connection is closed. */
export function endFailedRequest(req, res, answer) {
  try {
    if (res.headersSent || res.destroyed || req.socket.destroyed) return void req.socket.destroy();
    // What the handler had prepared, such as a reason phrase or a content encoding, does not describe this answer.
    res.statusMessage = '';
    for (const name of res.getHeaderNames()) res.removeHeader(name);
    answer();
  } catch { req.socket.destroy(); }
}

/**
 * Wraps a request handler so that a failure is answered by `answer(req, res)` in the service's own error format.
 * `req.handlerFailed`, set by the listener, takes the error; without it the error is reported here.
 */
export function answerFailures(handler, answer) {
  return async (req, res) => {
    try { return await handler(req, res); } catch (error) {
      // A body read that failed with the connection is not a defect. The listener judges it.
      if (req.errored && error === req.errored) throw error;
      if (req.handlerFailed) req.handlerFailed(error);
      else reportHandlerFailure({}, error);
      if (!res.writableEnded) endFailedRequest(req, res, () => answer(req, res));
    }
  };
}
