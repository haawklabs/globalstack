// Bounds what the clients of the agent-facing listeners can hold at once: connections, open requests, and request bodies.
// One gate serves every listener of the process, because they share its memory. It is used only with the grader enabled.

/** The bytes of request bodies held at once, from the environment. Throws when the setting is not usable. */
export function gateSettings(env = process.env) {
  const maxBytes = Number(env.GLOBALSTACK_MAX_INFLIGHT_BYTES ?? 16 * 1024 * 1024);
  if (!Number.isInteger(maxBytes) || maxBytes < 1) throw new Error('GLOBALSTACK_MAX_INFLIGHT_BYTES must be a positive whole number of bytes.');
  return { maxBytes };
}

const refusals = {
  bodyBytes: [413, 'RequestBodyTooLarge', 'The request body is larger than this instance accepts.'],
  bodyTime: [408, 'RequestTimeout', 'The request body did not arrive in time.'],
  bytesInFlight: [503, 'ServerBusy', 'This instance holds as many bytes of request bodies as it can. Send the request again later.'],
  answersInFlight: [503, 'ServerBusy', 'This instance waits for clients to read the answers they asked for. Read them, or send the request again later.'],
  requestsInFlight: [503, 'ServerBusy', 'This instance has as many requests open as it can. Send the request again later.'],
};
// Clients commonly retry three times, which then outlasts a body that takes all of its time.
const retryAfterSeconds = '10';
const smallChunk = 1024, joinedChunks = 256;

// The TCP connection under a TLS one. HTTPS and the proxy hand requests over on the TLS socket.
const connectionOf = socket => socket._parent ?? socket;

export function createRequestGate({ maxBytes = 16 * 1024 * 1024, maxConnections = 256, maxRequests = 128, maxPipelined = 16, maxUnreadBytes = 16 * 1024 * 1024, headersMs = 10_000, bodyMs = 30_000 } = {}) {
  let bytes = 0, arrivals = 0;
  // `connections` holds the exchanges of each whose answer is not sent yet. `waiting` holds the timers of those that only wait for
  // their client, longest waiting first. `exchanges` holds the accepted requests until their answer is sent.
  const connections = new Map(), waiting = new Map(), exchanges = new Map(), starting = [];

  /** The size of the answers that are written and not yet taken by their clients. */
  function unread() {
    let size = 0;
    for (const { res } of exchanges.values()) size += res.writableLength;
    return size;
  }
  /** One handler starts in each turn of the event loop: mostly it has written its answer before the next one is judged, and the grader is served in between. */
  function next() {
    const start = starting.shift();
    if (starting.length) setImmediate(next);
    start();
  }
  const turn = () => new Promise(resolve => { if (starting.push(resolve) === 1) setImmediate(next); });

  function busy(connection) {
    clearTimeout(waiting.get(connection));
    waiting.delete(connection);
  }
  function wait(connection, ms) {
    busy(connection);
    // After a stall the timer runs before what the client sent meanwhile is read.
    const timer = setTimeout(() => setImmediate(() => { if (waiting.get(connection) === timer) connection.destroy(); }), ms);
    waiting.set(connection, timer);
  }
  function release(exchange) {
    if (exchange.handling || !exchange.ended) return;
    bytes -= exchange.held;
    exchange.held = 0;
    // An unread body would stay with an idle connection.
    exchange.req.resume();
  }
  /** The emulator has nothing more to do for the exchange; its client has `ms` to finish its side. */
  function ended(exchange, ms) {
    if (exchange.ended) return;
    exchange.ended = true;
    const open = connections.get(exchange.connection);
    if (open && [...open].every(other => other.ended)) wait(exchange.connection, ms);
    release(exchange);
  }
  function drop(connection) {
    const open = connections.get(connection);
    if (!open) return;
    connections.delete(connection);
    busy(connection);
    for (const exchange of open) {
      exchanges.delete(exchange.req);
      exchange.cut?.();
      if (exchange.req) ended(exchange);
    }
  }
  function connected(connection) {
    if (connections.size >= maxConnections) {
      // An honest client sends its request at once, so the connection that has waited longest makes room.
      const [longest] = waiting.keys();
      if (longest === undefined) return void connection.destroy();
      drop(longest);
      longest.destroy();
    }
    connections.set(connection, new Set());
    wait(connection, headersMs);
    connection.once('close', () => drop(connection));
  }

  function refuse(exchange, res, limit) {
    const { req } = exchange, [status, code, message] = refusals[limit], text = JSON.stringify({ error: { code, message } });
    req.refusedLimit = limit;
    const open = connections.get(exchange.connection);
    if (open) open.closing = Math.min(exchange.order, open.closing ?? Infinity);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), 'x-ms-error-code': code,
      connection: 'close', ...(status === 503 ? { 'retry-after': retryAfterSeconds } : {}) });
    res.write(text);
    exchanges.delete(req);
    ended(exchange, headersMs);
  }

  /** Resolves to whether the whole body is in `req`, for the handler to read. Otherwise the request was answered here or its client left. */
  function receive(exchange, res, declared) {
    const { req } = exchange;
    return new Promise(resolve => {
      // Node hands every part of a body to `push`, whatever the framing, and null at its end.
      const push = req.push;
      let size = 0, small = [], refused = false;
      const settle = whole => { exchange.handling = whole; clearTimeout(timer); exchange.cut = null; resolve(whole); };
      const turnAway = limit => {
        refused = true;
        small = [];
        refuse(exchange, res, limit);
        settle(false);
      };
      const timer = setTimeout(() => setImmediate(() => { if (exchange.cut) { turnAway('bodyTime'); res.end(); } }), bodyMs);
      exchange.cut = () => settle(false);
      const take = length => {
        size += length;
        if (size > maxBytes) return turnAway('bodyBytes');
        if (bytes + length > maxBytes) return turnAway('bytesInFlight');
        bytes += length;
        exchange.held += length;
      };
      const join = () => { if (small.length) push.call(req, Buffer.concat(small)); small = []; };
      const end = () => {
        delete req.push;
        // Only now, so that a client which reads nothing before it has sent everything still gets the answer.
        if (refused) return void res.end();
        settle(true);
      };
      req.push = chunk => {
        if (chunk === null) { join(); push.call(req, null); end(); return false; }
        if (!refused) take(chunk.length);
        if (refused) return true;
        // A buffer for every byte of a finely chunked body would take many times its size.
        if (chunk.length < smallChunk) { if (small.push(chunk) === joinedChunks) join(); }
        else { join(); push.call(req, chunk); }
        return true;
      };
      if (declared > maxBytes) turnAway('bodyBytes');
      else if (bytes + declared > maxBytes) turnAway('bytesInFlight');
      // An injected delay lets a part arrive before the gate sees the request, and pauses the connection when it is long.
      else if (req.readableLength) take(req.readableLength);
      if (req.complete) end();
      else req._read();
    });
  }

  return {
    /** Counts the connections of a server, before it listens. */
    watch(server) {
      server.on('connection', connected);
      if (server.listenerCount('upgrade')) server.on('upgrade', (_req, socket) => this.hold(socket));
    },
    /** Exempts a connection that stopped carrying requests from the time limits. It still counts. */
    hold(socket) {
      const connection = connectionOf(socket);
      busy(connection);
      connections.get(connection)?.add({});
    },
    /** Counts the requests of a server. Goes around everything else that handles them, so that a delay injected by the grader counts too. */
    track(server) {
      const [handler] = server.listeners('request');
      if (!handler) return;
      server.off('request', handler);
      server.on('request', function tracked(req, res) {
        const connection = connectionOf(req.socket), open = connections.get(connection);
        if (!open || open.size >= maxPipelined) {
          // Answers to requests sent ahead on one connection wait in memory for the first one to be read.
          drop(connection);
          return void req.socket.destroy();
        }
        // Node fails an assertion when it answers a request after one that closes the connection.
        if (open.closing) return;
        const exchange = { req, res, connection, order: ++arrivals, held: 0, handling: false, ended: false, cut: null };
        exchanges.set(req, exchange);
        open.add(exchange);
        busy(connection);
        const end = res.end;
        res.end = function trackedEnd(...args) { const result = end.apply(this, args); ended(exchange, bodyMs); return result; };
        res.once('finish', () => {
          exchanges.delete(req);
          if (open.delete(exchange) && open.size === 0 && connections.has(connection)) wait(connection, headersMs);
        });
        return handler.call(this, req, res);
      });
    },
    /** Calls `handler` once the whole body has arrived, or answers the request itself. */
    handle(req, res, handler) {
      const exchange = exchanges.get(req), declared = Number(req.headers['content-length'] ?? 0);
      // The client left during an injected delay.
      if (!exchange) return undefined;
      const hasBody = declared > 0 || req.headers['transfer-encoding'] !== undefined;
      if (exchanges.size > maxRequests) {
        refuse(exchange, res, 'requestsInFlight');
        return void (hasBody && !req.complete ? req.resume().once('end', () => res.end()) : res.end());
      }
      const start = async () => {
        await turn();
        // An earlier request on the connection was refused, or the client left.
        if (exchange.order > connections.get(exchange.connection)?.closing) { exchanges.delete(req); return void ended(exchange, headersMs); }
        if (!exchanges.has(req)) return undefined;
        if (unread() <= maxUnreadBytes) return handler();
        refuse(exchange, res, 'answersInFlight');
        return void res.end();
      };
      if (!hasBody) return start();
      return receive(exchange, res, declared).then(async whole => {
        if (!whole) return;
        try { await start(); } finally { exchange.handling = false; release(exchange); }
      });
    },
    /** What is held now. */
    held: () => ({ bytes, requests: exchanges.size, connections: connections.size }),
  };
}
