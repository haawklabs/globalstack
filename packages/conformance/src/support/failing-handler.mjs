// Preloaded into the emulator with --import. A request whose `x-fail` header names one of these ways
// fails in the handler of the listener it reaches; every other request is served as usual.
import http from 'node:http';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const defect = () => { throw new Error('handler defect\n[globalstack] crash {}'); };
const ways = {
  // Before any await, with a header that would garble the answer if it were kept.
  thrown: (req, res) => { res.setHeader('content-encoding', 'gzip'); defect(); },
  rejected: async () => { await pause(5); defect(); },
  slow: async () => { await pause(2000); defect(); },
  // After a part of the answer was sent.
  started: async (req, res) => { res.writeHead(206, { 'content-length': 100 }).write('part'); await pause(50); defect(); },
  // The connection is gone, but its close is not reported yet.
  gone: req => { req.socket.destroy(); defect(); },
  // The failure comes after the connection closed, or after the answer was finished.
  closed: async req => { await new Promise(resolve => req.socket.once('close', resolve)); await pause(5); defect(); },
  finished: async (req, res) => { res.end('done'); await pause(5); defect(); },
  // Not part of the handling: a callback that nothing ties to the request.
  timer: (req, res) => { res.end('done'); setTimeout(defect, 5); },
};

// Under the request guard and the recorder, which take this handler off the server and put their own in its place.
const { on } = http.Server.prototype;
http.Server.prototype.on = function wrapped(event, listener) {
  if (event !== 'request' || ['guarded', 'recorded'].includes(listener.name)) return on.call(this, event, listener);
  return on.call(this, event, function failing(req, res) { return (ways[req.headers['x-fail']] ?? listener).call(this, req, res); });
};
