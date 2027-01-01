import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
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
    meta nfproto ipv4 ct state new tcp flags syn / syn,ack socket wildcard 0 socket cgroupv2 level 1 "globalstack" counter accept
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

const networkGuide = 'See docs/security/network-behaviour.md.';
export const hostPolicyMessages = {
  WORKLOAD_HOST_INVALID: `Managed workloads require a local Linux Docker host with a verifiable input policy. Use the local Docker socket, unset DOCKER_HOST and DOCKER_CONTEXT and check GLOBALSTACK_WORKLOAD_GATEWAY. ${networkGuide}`,
  WORKLOAD_CGROUP_REQUIRED: `Platform callbacks require the dedicated globalstack cgroup. Start the command inside /sys/fs/cgroup/globalstack. If the group or the workload input policy does not exist yet, create it first. ${networkGuide}`,
  WORKLOAD_CGROUP_UNREADABLE: `/proc/self/cgroup could not be read, so membership of the globalstack cgroup is unknown. Let this process read it; a sandbox or a restricted /proc can block it. ${networkGuide}`,
  WORKLOAD_POLICY_MISSING: `Managed bridge refused. The host policy is not installed. Have the host administrator install docs/security/workload-input.nft. ${networkGuide}`,
  WORKLOAD_POLICY_UNREADABLE: `Managed bridge refused. The host policy could not be read. Check that nft is installed and that nft read access works (verify-sudo when delegated). ${networkGuide}`,
  WORKLOAD_POLICY_MISMATCH: `Managed bridge refused. The active host policy differs from docs/security/workload-input.nft. Review and install the current policy. ${networkGuide}`,
};

// A refusal with a fixed text, which may be shown to the user. Docker command errors are not of this class.
export class HostPolicyError extends Error {
  name = 'HostPolicyError';
  constructor(code, options) {
    super(hostPolicyMessages[code], options);
    this.code = code;
  }
}

// Inspect only. A dedicated host administrator owns the rules and their lifetime.
export async function checkBridgePolicy({ env = process.env, execute = run, platform = false,
  readCgroup = () => readFile('/proc/self/cgroup', 'utf8') } = {}) {
  const mode = env.GLOBALSTACK_WORKLOAD_GATEWAY ?? 'verify';
  if (mode === 'trusted') return;
  if (!['verify', 'verify-sudo'].includes(mode) || process.platform !== 'linux' || env.DOCKER_HOST || env.DOCKER_CONTEXT) {
    throw new HostPolicyError('WORKLOAD_HOST_INVALID');
  }
  if (platform) {
    let cgroup;
    try { cgroup = await readCgroup(); }
    catch (cause) { throw new HostPolicyError('WORKLOAD_CGROUP_UNREADABLE', { cause }); }
    if (!/^0::\/globalstack(?:\/|$)/m.test(cgroup)) throw new HostPolicyError('WORKLOAD_CGROUP_REQUIRED');
  }
  const options = { timeout: 5000, maxBuffer: 16384 };
  const endpoint = await execute('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], options);
  const daemon = await execute('docker', ['info', '--format', '{{.Name}}'], options);
  if (endpoint.stdout.trim() !== 'unix:///var/run/docker.sock' || daemon.stdout.trim() !== hostname()) {
    throw new HostPolicyError('WORKLOAD_HOST_INVALID');
  }
  // The answer is read below, so it has to be in English.
  const english = { ...options, env: { ...process.env, LC_ALL: 'C' } };
  const args = ['-s', 'list', 'table', 'inet', 'globalstack_workloads'];
  let result;
  try {
    result = mode === 'verify-sudo'
      ? await execute('/usr/bin/sudo', ['-n', '/usr/sbin/nft', ...args], english)
      : await execute('/usr/sbin/nft', args, english);
  } catch (cause) {
    // nft has two wordings. Only its answer about this table shows that it is absent, not a missing program, socket or permission.
    const absent = /^Error: (?:Could not process rule: )?No such file or directory.*\nlist table inet globalstack_workloads$/m.test(cause.stderr);
    throw new HostPolicyError(absent ? 'WORKLOAD_POLICY_MISSING' : 'WORKLOAD_POLICY_UNREADABLE', { cause });
  }
  try { verifyBridgeRules(result.stdout); }
  catch (cause) { throw new HostPolicyError('WORKLOAD_POLICY_MISMATCH', { cause }); }
}
