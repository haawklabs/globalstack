// What stays open below /_globalstack/, by listener. docs/endpoints.md says so to users. A site deployment needs the site's own token.
const openRoutes = {
  arm: ['GET health', 'GET capabilities', 'GET coverage', 'GET tls/certificate'],
  imds: ['GET trust'],
  staticWebApps: ['POST staticsites/deploy'],
};

/** The decoded paths a request target can mean to a router: some read a leading double slash as a host, some do not. */
const readings = target => [target, target.replace(/^[/\\]+/, '/')].map(text =>
  new URL(text, 'http://localhost').pathname.replace(/%[0-7][0-9a-f]/gi, decodeURIComponent).toLowerCase());

/** True when a path is below /_globalstack/ at any point, also when it leaves again: some routers read only its beginning. */
function enters(path) {
  const at = [];
  return path.split(/[/\\]+/).some(part => {
    if (part === '..') at.pop();
    else if (part && part !== '.') at.push(part);
    return at[0] === '_globalstack';
  });
}

const isClosed = (name, { method, url }) => readings(url).some(path => enters(path)
  && !openRoutes[name]?.includes(`${method} ${path.replace(/^\/+_globalstack\/|\/$/g, '')}`));

/**
 * Closes the local routes of a listener, those below /_globalstack/, whether its handler knows them or not. `refusal(req)`
 * resolves to null for the administrator, and otherwise to the status, code and message of the answer.
 */
export function closeLocalRoutes(name, server, refusal) {
  const [handler] = server.listeners('request');
  if (!handler) return;
  server.off('request', handler);
  server.on('request', function checked(req, res) {
    if (!isClosed(name, req)) return handler.call(this, req, res);
    return refusal(req).then(refused => {
      if (!refused) return handler.call(this, req, res);
      const [status, code, message] = refused, body = JSON.stringify({ error: { code, message } });
      return void res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), connection: 'close' }).end(body);
    });
  });
}
