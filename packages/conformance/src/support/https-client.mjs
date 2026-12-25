import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { connect } from 'node:tls';

// Runs in a child process that trusts the emulator's certificate through NODE_EXTRA_CA_CERTS, so a test sends nothing it read from disk.
process.on('message', async ({ port, proxy, method, path, headers }) => {
  try {
    let route = { host: 'localhost', port, agent: false };
    if (proxy) {
      const [, socket] = await once(http.request({ host: '127.0.0.1', port: proxy, method: 'CONNECT', path: `${headers.host}:443` }).end(), 'connect');
      route = { createConnection: () => connect({ socket, servername: headers.host }) };
    }
    const [response] = await once(https.request({ ...route, method, path, headers }).end(), 'response');
    response.resume();
    await once(response, 'end');
    process.send({ status: response.statusCode });
  } catch (error) { process.send({ error: String(error) }); }
});
