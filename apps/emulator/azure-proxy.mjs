import { createServer } from 'node:http';
import { connect } from 'node:net';
import { createSecureContext, rootCertificates, TLSSocket } from 'node:tls';
import { issueHostCertificate } from '../../packages/core/src/local-certificate.mjs';

// Hostnames Azure tools call that this emulator answers for. Anything else, such as a tool's own downloads, is tunnelled to its real destination
// or, with pass-through off, refused.
const azureHost = /^(management\.azure\.com|login\.microsoftonline\.com|graph\.microsoft\.com)$|\.(core\.windows\.net|vault\.azure\.net|azurewebsites\.net|azurecr\.io|azure-api\.net|azconfig\.io|search\.windows\.net|eventgrid\.azure\.net|cognitiveservices\.azure\.com|openai\.azure\.com|azure-devices\.net|azuredatabricks\.net|digitaltwins\.azure\.net)$/;
const dataPlaneListeners = [['.azconfig.io', 'appConfiguration'], ['.azurewebsites.net', 'functions'], ['.azure-api.net', 'apiManagement'], ['.search.windows.net', 'search'],
  ['.eventgrid.azure.net', 'eventGrid'], ['.cognitiveservices.azure.com', 'cognitive'], ['.openai.azure.com', 'cognitive'], ['.azure-devices.net', 'iotHub'],
  ['.azuredatabricks.net', 'databricks']];

/** True when the proxy answers for this hostname itself. */
export function answersFor(host) {
  return azureHost.test(String(host).toLowerCase());
}

/** Name of the data-plane listener that routes this Azure hostname itself, or null when the management handler answers for it. */
export function listenerFor(host) {
  const name = String(host).split(':')[0].toLowerCase();
  return dataPlaneListeners.find(([suffix]) => name.endsWith(suffix))?.[1] ?? null;
}

/** The Host header for the local handler: storage and vault names become their local form, other Azure names stay as sent. */
export function localHost(host, port) {
  const name = String(host).split(':')[0].toLowerCase();
  const storage = /^([a-z0-9]+)\.(blob|queue|table|file|dfs)\.core\.windows\.net$/.exec(name);
  if (storage) return `${storage[1]}.${storage[2]}.localhost:${port}`;
  const vault = /^([a-z0-9-]+)\.vault\.azure\.net$/.exec(name);
  if (vault) return `${vault[1]}.vault.localhost:${port}`;
  return name;
}

/** Trusted roots for a tool behind the proxy: the public roots Node.js ships, plus the local certificate. */
export function proxyTrustBundle(localCertificate) {
  return `${rootCertificates.join('\n')}\n${localCertificate}`;
}

/**
 * Makes `server` an HTTPS proxy for Azure tools that cannot be pointed at another endpoint.
 * A CONNECT to an Azure hostname is answered here: TLS ends with a certificate issued for that name by the local
 * certificate, and the request goes to the handler `handlerFor` returns for the hostname's data-plane listener, or to `handler`.
 * A CONNECT to any other host on port 443 is passed through untouched for callers on loopback, or refused for every caller
 * when `passThrough` is false. `onTunnel` is called with the connection of each CONNECT that is passed through.
 */
export function attachAzureProxy(server, { key, handler, localPort, handlerFor = () => null, passThrough = true, outboundPolicy = null, onTunnel = () => {} }) {
  const contexts = new Map();
  const contextFor = host => {
    if (!contexts.has(host)) {
      if (contexts.size >= 500) contexts.clear();
      contexts.set(host, createSecureContext(issueHostCertificate({ host, signingKey: key })));
    }
    return contexts.get(host);
  };
  const inner = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, (req, res) => {
    const host = req.socket.globalstackProxyHost, listener = listenerFor(host);
    const direct = listener ? handlerFor(listener) : null;
    if (direct) return direct.call(inner, req, res);
    req.headers.host = localHost(host, localPort());
    return handler(req, res);
  });
  server.on('connect', (req, socket, head) => {
    const target = /^([a-z0-9.-]+):(\d+)$/i.exec(req.url ?? '');
    socket.on('error', () => socket.destroy());
    if (!target || target[2] !== '443') {
      socket.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n');
      return;
    }
    const host = target[1].toLowerCase();
    if (!answersFor(host)) {
      // Only a caller on this machine may use the proxy to reach other hosts.
      if (!passThrough || !/^(127\.|::1$|::ffff:127\.)/.test(socket.remoteAddress ?? '')) {
        socket.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n');
        return;
      }
      const open = (targetHost, family) => {
        // The client may disconnect while the outbound policy resolves DNS.
        if (socket.destroyed || socket.writableEnded) return;
        onTunnel(socket);
        const upstream = connect({ port: 443, host: targetHost, ...(family ? { family } : {}) }, () => {
          socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head.length) upstream.write(head);
          upstream.pipe(socket).pipe(upstream);
        });
        upstream.on('error', () => socket.end('HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\nconnection: close\r\n\r\n'));
        socket.on('close', () => upstream.destroy());
      };
      if (outboundPolicy) {
        outboundPolicy.check(host, 443).then(
          addresses => open(addresses[0].address, addresses[0].family),
          error => socket.end(error?.code === 'EOUTBOUNDREFUSED'
            ? 'HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n'
            : 'HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\nconnection: close\r\n\r\n'),
        );
        return;
      }
      open(host);
      return;
    }
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) socket.unshift(head);
    const secure = new TLSSocket(socket, { isServer: true, secureContext: contextFor(host) });
    secure.globalstackProxyHost = host;
    secure.on('error', () => secure.destroy());
    inner.emit('connection', secure);
  });
  return inner;
}
