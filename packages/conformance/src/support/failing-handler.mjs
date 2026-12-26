// Preloaded into the emulator with --import. A request whose `x-fail` header names one of these ways
// fails in the handler of the listener it reaches; every other request is served as usual.
import http from 'node:http';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const defect = () => { throw new Error('handler defect\n[globalstack] crash {}'); };
const ways = {
  // Before any await, with a header that would garble the answer if it were kept.
  thrown: (req, res) => { res.setHeader('content-encoding', 'gzip'); res.statusMessage = 'from the handler'; defect(); },
  rejected: async () => { await pause(5); defect(); },
  // Values that are not errors, the last with nothing that can be read.
  null: () => { throw null; },
  string: async () => { throw 'only text'; },
  opaque: () => { throw { get message() { throw new Error('message'); }, get stack() { throw new Error('stack'); } }; },
  bare: () => { throw Object.create(null); },
  long: () => { throw new Error('x'.repeat(100000)); },
  slow: async () => { await pause(2000); defect(); },
  // After a part of the answer was sent.
  started: async (req, res) => { res.writeHead(206, { 'content-length': 100 }).write('part'); await pause(50); defect(); },
  // The connection is gone, but its close is not reported yet.
  gone: req => { req.socket.destroy(); defect(); },
  // The failure comes after the connection closed, or after the answer was finished.
  closed: async req => { await new Promise(resolve => req.socket.once('close', resolve)); await pause(5); defect(); },
  finished: async (req, res) => { res.end('done'); await pause(5); defect(); },
  late: async (req, res) => { res.end('done'); await pause(3000); defect(); },
  never: () => new Promise(() => {}),
  // Not part of the handling: a callback that nothing ties to the request.
  timer: (req, res) => { res.end('done'); setTimeout(defect, 5); },
};

// Only a server's first handler, its own. The Host check, the request guard and the recorder take it off and put theirs in its place.
const { on } = http.Server.prototype, seen = new WeakSet();
http.Server.prototype.on = function wrapped(event, listener) {
  if (event !== 'request' || seen.has(this)) return on.call(this, event, listener);
  seen.add(this);
  return on.call(this, event, function failing(req, res) {
    const result = (ways[req.headers['x-fail']] ?? listener).call(this, req, res);
    // Whether the listener's own handler gives back its promise, which is what ties a rejection to the request.
    if (req.headers['x-watch']) console.error(`[test] returned ${req.url} ${result instanceof Promise}`);
    return result;
  });
};
