import { errorCatalog } from '../../packages/core/src/error-catalog.mjs';

/** The innermost code of an error answer that the catalog knows. Messages are not read: they repeat what the client sent. */
function knownCode(error, depth = 0) {
  if (depth < 5 && error) {
    for (const inner of [...(Array.isArray(error.details) ? error.details : []), error.innererror]) {
      const code = knownCode(inner, depth + 1);
      if (code) return code;
    }
  }
  return typeof error?.code === 'string' && Object.hasOwn(errorCatalog(), error.code) ? error.code : undefined;
}

/** Gives every response `explainError`, which the senders of error answers call to add the portal page of the code as a header. */
export function explainErrors(server, page) {
  const [handler] = server.listeners('request');
  if (!handler) return;
  server.off('request', handler);
  server.on('request', function explained(req, res) {
    res.explainError = error => {
      const code = knownCode(error), url = code && page();
      if (url) res.setHeader('x-globalstack-explain', `${url}?code=${code}`);
    };
    return handler.call(this, req, res);
  });
}
