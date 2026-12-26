import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { connect } from 'node:tls';

// Runs in a child process that trusts the emulator's certificate through NODE_EXTRA_CA_CERTS, so a test sends nothing it read from disk.
process.on('message', async ({ port, proxy, method, path, headers, servername, bytes }) => {
  try {
    // Another protocol over TLS: sends the bytes, answers with the first ones that come back, and drops the connection.
    if (bytes) {
      const socket = connect({ host: '127.0.0.1', port, servername });
      await once(socket, 'secureConnect');
      socket.write(Buffer.from(bytes, 'base64'));
      const [first] = await once(socket, 'data');
      socket.destroy();
      return process.send({ bytes: first.toString('base64') });
    }
    let route = { host: 'localhost', port, agent: false };
    if (proxy) {
      const [, socket] = await once(http.request({ host: '127.0.0.1', port: proxy, method: 'CONNECT', path: `${headers.host}:443` }).end(), 'connect');
      route = { createConnection: () => connect({ socket, servername: headers.host }) };
    }
    const [response] = await once(https.request({ ...route, method, path, headers }).end(), 'response');
    let text = '';
    response.setEncoding('utf8').on('data', chunk => { text += chunk; });
    await once(response, 'end');
    process.send({ status: response.statusCode, text });
  } catch (error) { process.send({ error: String(error) }); }
});
