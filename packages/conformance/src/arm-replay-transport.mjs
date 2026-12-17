import { once } from 'node:events';
import { IncomingMessage, ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import { createArmRequestHandler } from '../../azure-control-plane/src/server.mjs';
import { withHostAllowlist } from '../../core/src/host-allowlist.mjs';

// A synthetic Host lets ARM construct operation links. No listener or client
// socket is created. Every request goes to this instance's handler.
const host = '127.0.0.1:4566';
const origin = `http://${host}`;

export function operationPath(link) {
  const url = new URL(link, origin);
  if (url.origin !== origin || url.username || url.password) throw new Error('Unexpected ARM operation origin');
  return url.pathname + url.search;
}

export function createReplayTransport(options) {
  const handle = withHostAllowlist(createArmRequestHandler({ ...options, persist: false }));
  return async function send(method, path, body) {
    if (!/^\/(?!\/)/.test(path) || /[\\\r\n]/.test(path)) throw new Error('Expected an ARM request path');
    const payload = body == null ? null : Buffer.from(JSON.stringify(body));
    const stream = new PassThrough();
    const req = new IncomingMessage(stream);
    req.method = method;
    req.url = path;
    req.httpVersion = '1.1';
    req.httpVersionMajor = 1;
    req.httpVersionMinor = 1;
    req.headers = {
      host, authorization: `Bearer ${process.env.GLOBALSTACK_AZURE_ACCESS_TOKEN ?? 'globalstack-local-token'}`,
      'content-type': 'application/json',
      ...(payload && { 'content-length': String(payload.length) }),
    };
    if (payload) req.push(payload);
    req.push(null);
    req.complete = true;

    // Keep Node's status and header serialization, with a memory stream as
    // the response sink. Disable chunk framing so the body is plain bytes.
    const res = new ServerResponse(req);
    res.useChunkedEncodingByDefault = false;
    res.assignSocket(stream);
    const chunks = [];
    stream.on('data', chunk => chunks.push(chunk));
    try {
      const finished = once(res, 'finish');
      await handle(req, res);
      await finished;
      const wire = Buffer.concat(chunks);
      const boundary = wire.indexOf('\r\n\r\n');
      if (boundary < 0) throw new Error('Incomplete ARM response');
      const headers = {};
      for (const line of wire.toString('latin1', 0, boundary).split('\r\n').slice(1)) {
        const i = line.indexOf(':');
        headers[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim();
      }
      const text = wire.toString('utf8', boundary + 4);
      let parsed = text || null;
      try { if (text) parsed = JSON.parse(text); } catch { /* retain non-JSON errors */ }
      return { status: res.statusCode, headers, body: parsed };
    } finally {
      stream.destroy();
    }
  };
}
