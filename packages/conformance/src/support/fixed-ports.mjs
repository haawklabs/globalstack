import { createServer } from 'node:net';

// Below the range that Linux gives to outgoing connections and to port 0.
const first = 20000, slices = 60, size = 200;
let slice = null, taken = 0;

const listen = port => new Promise(resolve => {
  const server = createServer().once('error', () => resolve(null));
  server.listen({ port, host: '127.0.0.1', exclusive: true }, () => resolve(server));
});
const free = async port => {
  const probe = await listen(port);
  if (probe) await new Promise(resolve => probe.close(resolve));
  return Boolean(probe);
};

/** A range of ports for this process. A listener on its first port keeps other test processes out until this one ends. */
async function claimSlice() {
  for (let tries = 0; tries < slices; tries += 1) {
    const start = first + ((process.pid + tries) % slices) * size;
    const claim = await listen(start);
    if (claim) { claim.unref(); return start; }
  }
  throw new Error('no free port range for the emulator');
}

/** The environment with a port of its own for each listener that asks for any. A reset closes listeners and opens them again, and another process could take an ephemeral port in between. */
export async function fixedPorts(env) {
  const start = await (slice ??= claimSlice());
  const result = { ...env };
  const names = Object.keys(env).filter(name => /^GLOBALSTACK_\w+_PORT$/.test(name) && env[name] === '0');
  for (let tries = 0; names.length; tries += 1) {
    if (tries === size) throw new Error('no free ports for the emulator');
    const port = start + 1 + taken++ % (size - 1);
    if (await free(port)) result[names.pop()] = String(port);
  }
  return result;
}
