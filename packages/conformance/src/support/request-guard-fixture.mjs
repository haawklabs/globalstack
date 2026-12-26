// A one-listener server behind the request guard, with a handler that fails in the way named by argv[2].
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { installCrashRecord } from '../../../../apps/emulator/crash.mjs';
import { guardRequests } from '../../../../apps/emulator/request-guard.mjs';

installCrashRecord();
const read = async req => { let size = 0; for await (const chunk of req) size += chunk.length; return size; };
const lookalike = () => Object.assign(new Error('aborted'), { code: 'ECONNRESET' });
const handlers = {
  // The client leaves in the middle of the body.
  abort: async (req, res) => { await read(req); res.end('read'); },
  // The same, read with events and a promise.
  events: (req, res) => new Promise((resolve, reject) => { req.on('data', () => {}); req.on('end', resolve); req.on('error', reject); }).then(() => res.end('read')),
  // The same, queued behind a request on the same connection that is never answered.
  queued: async (req, res) => { if (req.url === '/held') return; await read(req); res.end('read'); },
  // A defect of the emulator's own while the client is gone.
  defect: async (req, res) => { await read(req).catch(() => {}); null.property; res.end(); },
  // An error with the same code and message from somewhere else, as a backend reset has, after the client left.
  lookalike: async (req, res) => { await read(req).catch(() => {}); throw lookalike(); },
  // The handler ends the request itself and then reads it.
  selfDestroyed: async (req, res) => { req.destroy(); await read(req); res.end(); },
  // The emulator ends the exchange itself: the body read then fails exactly as it does when the client leaves.
  endedHere: async (req, res) => { res.destroy(); await read(req); },
  // A throw before any await.
  thrown: () => { throw new TypeError('sync defect'); },
};
const server = createServer(handlers[process.argv[2]]);
guardRequests(server);
server.listen(0, '127.0.0.1', () => {
  // Fifty bytes promised, one sent, then the connection is cut.
  const socket = connect(server.address().port, '127.0.0.1', () => {
    if (process.argv[2] === 'queued') socket.write('GET /held HTTP/1.1\r\nHost: localhost\r\n\r\n');
    socket.write('PUT /x HTTP/1.1\r\nHost: localhost\r\nContent-Length: 50\r\n\r\n{');
    setTimeout(() => socket.destroy(), 100);
  });
  socket.on('error', () => {});
  // Still running a moment after the cut means the failure did not end the process.
  setTimeout(() => { process.stdout.write('alive\n'); process.exit(0); }, 1200);
});
