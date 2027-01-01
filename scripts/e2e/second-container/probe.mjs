// Runs in a container next to the emulator, with the client's environment and certificate. Arguments name the probes; none runs all.
// `direct=host` and `proxy=host` aim those two at another outside host than the default. `closed=host:port` runs only when named.
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';
import { connect as secureConnect } from 'node:tls';

const require = (condition, message) => { if (!condition) throw Error(message); };

async function deadline(phase, run) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(Error(`Timed out during ${phase}`)), 10_000);
  try {
    return await run(controller.signal);
  } catch (error) {
    controller.signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function tunnel(host) {
  const proxy = new URL(process.env.HTTPS_PROXY);
  return new Promise((resolve, reject) => {
    const req = request({ host: proxy.hostname, port: proxy.port, method: 'CONNECT', path: `${host}:443`, agent: false, timeout: 10_000 });
    req.on('connect', (response, socket) => resolve({ status: response.statusCode, socket }));
    req.on('timeout', () => req.destroy(Error(`The proxy did not answer CONNECT ${host}`)));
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
    const health = await deadline('proxy health retrieval', async signal =>
      (await fetch(new URL('/_globalstack/health', process.env.HTTPS_PROXY), { signal })).json());
    require(health.tls?.proxy?.passThrough === false, 'The proxy is in pass-through mode');
  },

  async https() {
    const { status, socket } = await tunnel('management.azure.com');
    let secure;
    try {
      require(status === 200, `CONNECT to the management host answered ${status}`);
      secure = secureConnect({ socket, servername: 'management.azure.com', ca: readFileSync(process.env.SSL_CERT_FILE) });
      await deadline('TLS negotiation', signal => once(secure, 'secureConnect', { signal }));
      const answer = await deadline('management response', signal => new Promise((resolve, reject) => {
        request({ signal, createConnection: () => secure, path: '/subscriptions?api-version=2022-12-01',
          headers: { host: 'management.azure.com', authorization: 'Bearer globalstack-local-token' } }, resolve).on('error', reject).end();
      }));
      require(answer.statusCode === 200, `The management request answered ${answer.statusCode}`);
    } finally {
      (secure ?? socket).destroy();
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
    console.error(`probe ${name}: FAILED: ${error.message}`);
    process.exit(1);
  }
}
