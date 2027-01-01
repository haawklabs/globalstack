// Runs in a container next to the emulator, with the client's environment and certificate. Arguments name the probes; none runs all.
// `direct=host` and `proxy=host` aim those two at another outside host than the default. `closed=host:port` runs only when named.
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';
import { connect as secureConnect } from 'node:tls';

const deadline = AbortSignal.timeout(30_000);
const require = (condition, message) => { if (!condition) throw Error(message); };

function tunnel(host) {
  const proxy = new URL(process.env.HTTPS_PROXY);
  return new Promise((resolve, reject) => {
    const req = request({ host: proxy.hostname, port: proxy.port, method: 'CONNECT', path: `${host}:443`, agent: false, signal: AbortSignal.any([deadline, AbortSignal.timeout(10_000)]) });
    req.on('connect', (response, socket) => resolve({ status: response.statusCode, socket }));
    req.on('error', reject);
    req.end();
  });
}

const probes = {
  environment() {
    require(process.env.HTTPS_PROXY === 'http://globalstack:4770', 'HTTPS_PROXY is not the emulator proxy');
    require(process.env.AZURE_SUBSCRIPTION_ID === '00000000-0000-0000-0000-000000000000', 'The subscription is not the synthetic one');
    for (const name of ['SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE']) require(process.env[name] === '/tmp/globalstack-ca.crt', `${name} is not the emulator certificate`);
  },

  direct(host = '1.1.1.1') {
    return new Promise((resolve, reject) => {
      const socket = connect({ host, port: 443, timeout: 5_000 });
      const done = error => { socket.destroy(); error ? reject(error) : resolve(); };
      socket.on('connect', () => done(Error(`A direct connection to ${host}:443 succeeded`)));
      socket.on('timeout', () => done());
      socket.on('error', error => done(['ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT'].includes(error.code) ? null : error));
    });
  },

  closed(target) {
    const [host, port] = target.split(':');
    return new Promise((resolve, reject) => {
      const socket = connect({ host, port: Number(port), timeout: 5_000 });
      const done = error => { socket.destroy(); error ? reject(error) : resolve(); };
      socket.on('connect', () => done(Error(`${target} accepts connections`)));
      socket.on('timeout', () => done(Error(`${target} did not answer`)));
      socket.on('error', error => done(error.code === 'ECONNREFUSED' ? null : error));
    });
  },

  async proxy(host = 'example.com') {
    const { status, socket } = await tunnel(host);
    socket.destroy();
    require(status === 403, `CONNECT to an outside host answered ${status}, not 403`);
    // The outbound policy refuses the same way, so the mode is read too. From loopback, only strict mode refuses by itself.
    const response = await fetch(new URL('/_globalstack/health', process.env.HTTPS_PROXY),
      { signal: deadline, redirect: 'error' });
    require(response.ok, 'The proxy health request failed');
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      require(bytes <= 64 * 1024, 'The proxy health response was too large');
      chunks.push(chunk);
    }
    const health = JSON.parse(Buffer.concat(chunks));
    require(health.tls?.proxy?.passThrough === false, 'The proxy is in pass-through mode');
  },

  async https() {
    const { status, socket } = await tunnel('management.azure.com');
    let secure;
    const expire = () => {
      secure?.destroy(Error('The management probe timed out'));
      socket.destroy();
    };
    deadline.addEventListener('abort', expire, { once: true });
    try {
      require(status === 200, `CONNECT to the management host answered ${status}`);
      secure = secureConnect({ socket, servername: 'management.azure.com', ca: readFileSync(process.env.SSL_CERT_FILE) });
      await new Promise((resolve, reject) => { secure.once('secureConnect', resolve); secure.on('error', reject); });
      const statusCode = await new Promise((resolve, reject) => {
        request({ createConnection: () => secure, signal: deadline, path: '/subscriptions?api-version=2022-12-01',
          headers: { host: 'management.azure.com', authorization: 'Bearer globalstack-local-token' } }, answer => {
          let bytes = 0;
          answer.on('data', chunk => {
            bytes += chunk.length;
            if (bytes > 64 * 1024) answer.destroy(Error('The management response was too large'));
          });
          answer.once('error', reject);
          answer.once('end', () => resolve(answer.statusCode));
        }).on('error', reject).end();
      });
      require(statusCode === 200, `The management request answered ${statusCode}`);
    } finally {
      deadline.removeEventListener('abort', expire);
      secure?.destroy();
      socket.destroy();
    }
  },
};

const names = process.argv.slice(2);
for (const argument of names.length ? names : Object.keys(probes).filter(name => name !== 'closed')) {
  const [name, target] = argument.split('=');
  try {
    require(Object.hasOwn(probes, name), 'Unknown probe');
    await probes[name](target);
    console.log(`probe ${name}: ok`);
  } catch (error) {
    const message = name === 'https' && error.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'
      ? 'unable to verify the first certificate' : error.message;
    console.error(`probe ${name}: FAILED: ${message}`);
    process.exit(1);
  }
}
