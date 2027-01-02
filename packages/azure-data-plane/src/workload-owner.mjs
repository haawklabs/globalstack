import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { promisify } from 'node:util';

const run = promisify(execFile);

// Linux process start time in clock ticks, so a reused PID is not mistaken for the owner. Null elsewhere.
function startTicks(pid) {
  try { return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1).split(' ')[19] ?? null; }
  catch { return null; }
}

export function workloadOwnerLabel(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const ticks = startTicks(pid);
  return ticks === null ? null : `${hostname()}/${pid}/${ticks}`;
}

const owner = workloadOwnerLabel(process.pid) ?? `${hostname()}/${process.pid}/0`;

// Docker arguments that tag a container or network with this runtime process.
export const workloadOwnerArgs = () => ['--label', `globalstack.owner=${owner}`];

// The host policy matches these bridge names even before Docker attaches the
// first container. Six prefix characters and nine hex digits fit IFNAMSIZ.
export function internalBridgeArgs({ platform = false } = {}) {
  const suffix = randomBytes(5).toString('hex').slice(0, 9);
  const bridge = `gsw-${platform ? 'a' : 's'}-${suffix}`;
  return ['--internal', '--opt', `com.docker.network.bridge.name=${bridge}`];
}

function ownerAlive(label) {
  const [host, pid, ticks] = String(label).split('/');
  if (host !== hostname()) return true;
  const id = Number(pid);
  if (!Number.isInteger(id) || id <= 0) return true;
  try { process.kill(id, 0); } catch (error) { return error.code === 'EPERM'; }
  const current = startTicks(id);
  return current === null || ticks === '0' || current === ticks;
}

/**
 * Removes containers and networks labelled by a GlobalStack process on this host that no longer runs.
 * Resources without the owner label, or owned by a live process, are never touched.
 */
export async function reclaimOrphanedWorkloads({ exec = run, log = () => {}, onlyOwner } = {}) {
  const reclaimed = { containers: [], networks: [] };
  const eligible = label => (onlyOwner === undefined || label === onlyOwner) && !ownerAlive(label);
  const filter = onlyOwner === undefined ? 'label=globalstack.owner' : `label=globalstack.owner=${onlyOwner}`;
  const list = async args => (await exec('docker', args, { timeout: 20000 })).stdout.split('\n').map(line => line.trim()).filter(Boolean)
    .map(line => { const [id, ...rest] = line.split(' '); return { id, label: rest.join(' ') }; });
  for (const item of await list(['ps', '-a', '--filter', filter, '--format', '{{.ID}} {{.Label "globalstack.owner"}}'])) {
    if (!eligible(item.label)) continue;
    await exec('docker', ['rm', '-f', item.id], { timeout: 30000 }).then(() => reclaimed.containers.push(item.id), error => log({ surface: 'workload-reclaim', id: item.id, error: error.message }));
  }
  for (const item of await list(['network', 'ls', '--filter', filter, '--format', '{{.ID}} {{.Label "globalstack.owner"}}'])) {
    if (!eligible(item.label)) continue;
    await exec('docker', ['network', 'rm', item.id], { timeout: 30000 }).then(() => reclaimed.networks.push(item.id), error => log({ surface: 'workload-reclaim', id: item.id, error: error.message }));
  }
  return reclaimed;
}
