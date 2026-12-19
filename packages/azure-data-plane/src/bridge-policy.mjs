import { execFile } from 'node:child_process';
import { hostname } from 'node:os';
import { promisify } from 'node:util';

const run = promisify(execFile);
const compact = text => text.trim().replace(/\s+/g, ' ');
// Canonical output of nft --stateless list, including rule order. Unknown renderings fail closed.
const expected = compact(`table inet globalstack_workloads {
  chain input {
    type filter hook input priority filter - 10; policy accept;
    iifname "gsw-a-*" jump platform
    iifname "gsw-s-*" jump backend
  }
  chain platform {
    meta nfproto ipv4 meta l4proto tcp ct state established counter accept
    meta nfproto ipv4 ct state new tcp flags syn / syn,ack socket wildcard 0 counter accept
    jump backend
  }
  chain backend {
    ct direction reply ct state established counter accept
    counter drop
  }
}`);

export function verifyBridgeRules(text) {
  if (compact(text) !== expected) throw new Error('The active GlobalStack workload input policy differs from the expected policy.');
}

// Inspect only. A dedicated host administrator owns the rules and their lifetime.
export async function checkBridgePolicy({ env = process.env, execute = run } = {}) {
  const mode = env.GLOBALSTACK_WORKLOAD_GATEWAY ?? 'verify';
  if (mode === 'trusted') return;
  if (!['verify', 'verify-sudo'].includes(mode) || process.platform !== 'linux' || env.DOCKER_HOST || env.DOCKER_CONTEXT) {
    throw new Error('Managed workloads require a local Linux Docker host with a verifiable input policy.');
  }
  const options = { timeout: 5000, maxBuffer: 16384 };
  const endpoint = await execute('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], options);
  const daemon = await execute('docker', ['info', '--format', '{{.Name}}'], options);
  if (endpoint.stdout.trim() !== 'unix:///var/run/docker.sock' || daemon.stdout.trim() !== hostname()) {
    throw new Error('Cannot verify a different Docker host.');
  }
  try {
    const args = ['-s', 'list', 'table', 'inet', 'globalstack_workloads'];
    const result = mode === 'verify-sudo'
      ? await execute('/usr/bin/sudo', ['-n', '/usr/sbin/nft', ...args], options)
      : await execute('/usr/sbin/nft', args, options);
    verifyBridgeRules(result.stdout);
  } catch (cause) {
    throw new Error('Managed bridge refused. Check the host policy and nft read access in docs/security/network-behaviour.md.', { cause });
  }
}
