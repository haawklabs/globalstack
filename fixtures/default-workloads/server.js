const { createServer } = require('node:http');
const { blob } = require('./identity-blob.js');

createServer(async (req, res) => {
  const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  try {
    if (req.url === '/healthz') return send(200, { ok: true });
    if (req.url === '/seed') return send(200, await blob('PUT', 'data/hello.txt', 'hello from blob'));
    if (req.url === '/read') return send(200, await blob('GET', 'data/hello.txt'));
    send(200, { app: process.env.APP_NAME ?? null });
  } catch (error) { send(500, { error: String(error.message) }); }
}).listen(Number(process.env.PORT ?? 8080), '0.0.0.0');
