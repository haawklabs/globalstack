import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { DockerWorkloadsDisabledError, dockerWorkloadsEnabled } from './docker-workloads.mjs';
import { workloadOwnerArgs } from './workload-owner.mjs';
import { outboundFetch } from './outbound-policy.mjs';
import { loadYaml } from './optional-modules.mjs';

const run = promisify(execFile);
const lower = value => String(value ?? '').toLowerCase();
const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
const encoded = (bytes, pipe = '') => `<<'GLOBALSTACK_EOF'${pipe}\n${Buffer.from(bytes).toString('base64').replace(/.{1,76}/g, '$&\n')}GLOBALSTACK_EOF\n`;
const heredoc = (bytes, target, append = false) => `base64 -d ${append ? '>>' : '>'} ${quote(target)} ${encoded(bytes)}`;
const gunzip = bytes => gunzipSync(bytes, { maxOutputLength: 16 * 1024 * 1024 });
const unzip = bytes => bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzip(bytes) : bytes;
const downloadDirectory = '/var/lib/waagent/custom-script/download/0';

export const defaultComputeImages = Object.freeze({ 'ubuntu-22.04': 'ubuntu:22.04@sha256:b000e69a50ff940390233025e7a337fb8469b509e2334fa4d018ac30f3e18cdb', 'ubuntu-24.04': 'ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391' });

function commandLine(item) {
  return Array.isArray(item) ? item.map(quote).join(' ') : String(item);
}

/**
 * Translates base64 customData into a bash script that applies the supported cloud-init subset.
 * Returns the script and the names of the parts that were skipped.
 */
export function cloudInitScript(customData) {
  if (!customData) return { script: '', skipped: [] };
  const text = unzip(Buffer.from(customData, 'base64')).toString('utf8');
  const lines = ['mkdir -p /var/lib/cloud/instance/scripts', `echo "Cloud-init v. globalstack running 'modules:final' at $(date -u)"`];
  if (text.startsWith('#!')) {
    lines.push(heredoc(text, '/var/lib/cloud/instance/scripts/part-001'), 'chmod 700 /var/lib/cloud/instance/scripts/part-001',
      '/var/lib/cloud/instance/scripts/part-001');
    return { script: lines.join('\n'), skipped: [] };
  }
  if (!text.startsWith('#cloud-config')) {
    return { script: '', skipped: [text.startsWith('#include') ? '#include' : /^content-type:\s*multipart/im.test(text) ? 'mime-multipart' : 'unrecognized-user-data'] };
  }
  const YAML = loadYaml();
  let config;
  try { config = YAML.parse(text) ?? {}; } catch { return { script: '', skipped: ['invalid-cloud-config'] }; }
  if (!config || typeof config !== 'object' || Array.isArray(config)) return { script: '', skipped: ['invalid-cloud-config'] };
  const handled = new Set(['bootcmd', 'write_files', 'package_update', 'package_upgrade', 'packages', 'runcmd']);
  const skipped = Object.keys(config).filter(key => !handled.has(key));
  const commands = list => (Array.isArray(list) ? list : []).map(commandLine);
  const writeFile = file => {
    if (!file || typeof file.path !== 'string') return '';
    const encoding = lower(file.encoding);
    let bytes = Buffer.from(String(file.content ?? ''), /b64|base64/.test(encoding) ? 'base64' : 'utf8');
    if (/gz|gzip/.test(encoding)) bytes = gunzip(bytes);
    return [`mkdir -p "$(dirname ${quote(file.path)})"`, heredoc(bytes, file.path, file.append === true).trimEnd(),
      `chmod ${quote(file.permissions ?? '0644')} ${quote(file.path)}`, ...(file.owner ? [`chown ${quote(file.owner)} ${quote(file.path)} || true`] : [])].join('\n');
  };
  const files = Array.isArray(config.write_files) ? config.write_files : [];
  lines.push(...commands(config.bootcmd));
  lines.push(...files.filter(file => file?.defer !== true).map(writeFile));
  const packages = (Array.isArray(config.packages) ? config.packages : []).map(item => Array.isArray(item) ? `${item[0]}=${item[1]}` : String(item));
  if (config.package_update === true || config.package_upgrade === true || (packages.length && config.package_update !== false)) lines.push('apt-get update');
  if (config.package_upgrade === true) lines.push('DEBIAN_FRONTEND=noninteractive apt-get upgrade -y');
  if (packages.length) lines.push(`DEBIAN_FRONTEND=noninteractive apt-get install -y ${packages.map(quote).join(' ')}`);
  lines.push(...files.filter(file => file?.defer === true).map(writeFile));
  const runcmd = commands(config.runcmd);
  if (runcmd.length) {
    lines.push(heredoc(`#!/bin/sh\n${runcmd.join('\n')}\n`, '/var/lib/cloud/instance/scripts/runcmd'), 'chmod 700 /var/lib/cloud/instance/scripts/runcmd',
      '/var/lib/cloud/instance/scripts/runcmd');
  }
  return { script: lines.join('\n'), skipped };
}

function bootScript(spec) {
  const user = spec.adminUsername;
  const lines = ['exec >> /var/log/cloud-init-output.log 2>&1', 'mkdir -p /var/lib/cloud/instance'];
  if (user) {
    lines.push(`id -u ${quote(user)} >/dev/null 2>&1 || useradd -m -s /bin/bash ${quote(user)}`);
    if (spec.sshPublicKeys?.length) {
      lines.push(`mkdir -p ${quote(`/home/${user}/.ssh`)}`, heredoc(`${spec.sshPublicKeys.join('\n')}\n`, `/home/${user}/.ssh/authorized_keys`).trimEnd(),
        `chmod 700 ${quote(`/home/${user}/.ssh`)}`, `chmod 600 ${quote(`/home/${user}/.ssh/authorized_keys`)}`,
        `chown -R ${quote(`${user}:${user}`)} ${quote(`/home/${user}/.ssh`)}`);
    }
    if (spec.adminPassword) lines.push(`base64 -d ${encoded(`${user}:${spec.adminPassword}\n`, ' | chpasswd')}`.trimEnd());
  }
  const init = cloudInitScript(spec.customData);
  if (spec.customData) lines.push(heredoc(Buffer.from(spec.customData, 'base64'), '/var/lib/cloud/instance/user-data.txt').trimEnd());
  if (init.script) lines.push('(', init.script, ')');
  lines.push('touch /var/lib/cloud/instance/boot-finished', 'echo "Cloud-init v. globalstack finished at $(date -u)"');
  return { script: `${lines.join('\n')}\n`, skipped: init.skipped };
}

/**
 * Runs Linux VMs and scale set instances as Docker containers. One container per machine, on its own labelled
 * network, with data disks as labelled volumes. Only operator-mapped images run; nothing here takes Docker flags from ARM.
 */
export function createComputeRuntime({ exec = run, dockerWorkloads = dockerWorkloadsEnabled(), images = defaultComputeImages,
  imdsEndpoint = null, fetchFile = outboundFetch, temporaryDirectory = tmpdir(), commandTimeoutMs = 30 * 60 * 1000, log = () => {} } = {}) {
  const machines = new Map(), addresses = new Map(), volumes = new Set();
  let endpoint = imdsEndpoint;
  const docker = (args, options = {}) => exec('docker', args, { timeout: 120000, maxBuffer: 16 * 1024 * 1024, ...options });
  const ignoreMissing = pattern => error => { if (!pattern.test(`${error.stderr ?? ''} ${error.message ?? ''}`)) throw error; };

  function entry(id) {
    const key = lower(id);
    if (!machines.has(key)) machines.set(key, { id, key, state: 'pending', task: Promise.resolve(), snapshots: [], booted: false });
    return machines.get(key);
  }
  function serialize(machine, work) {
    const next = machine.task.catch(() => {}).then(work);
    machine.task = next;
    return next;
  }

  async function copyAndRun(container, content, { env = {}, timeout = commandTimeoutMs } = {}) {
    const directory = await mkdtemp(join(temporaryDirectory, 'gs-vm-'));
    const file = join(directory, 'script.sh'), target = `/tmp/gs-${randomUUID()}.sh`;
    try {
      await writeFile(file, content, { mode: 0o600 });
      await docker(['cp', file, `${container}:${target}`]);
      try {
        const { stdout, stderr } = await docker(['exec', ...Object.keys(env).flatMap(name => ['-e', name]), container, '/bin/bash', target],
          { timeout, env: { ...process.env, ...env } });
        return { exitCode: 0, stdout, stderr };
      } catch (error) {
        if (typeof error.code !== 'number') throw error;
        return { exitCode: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
      } finally {
        await docker(['exec', container, 'rm', '-f', target]).catch(() => {});
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  function runArguments(machine, spec, image, mode) {
    const memory = `${spec.memoryMb}m`;
    const environment = endpoint ? ['-e', `AZURE_POD_IDENTITY_AUTHORITY_HOST=${endpoint}`, '-e', `GLOBALSTACK_IMDS_ENDPOINT=${endpoint}`] : [];
    return [mode, ...(mode === 'run' ? ['-d'] : []), '--init', '--pull', 'missing', '--name', machine.name,
      '--hostname', String(spec.computerName).slice(0, 63), '--network', machine.network,
      '--label', 'globalstack.managed=compute-vm', '--label', `globalstack.resource-id=${machine.key}`, ...workloadOwnerArgs(),
      '--cpus', String(Math.min(spec.cpus, availableParallelism())), '--memory', memory, '--memory-swap', memory, '--pids-limit', '4096',
      '--add-host', 'host.docker.internal:host-gateway', ...environment,
      ...spec.dataDisks.flatMap(disk => ['-v', `${disk.volume}:/datadisks/lun${disk.lun}`]), image, 'sleep', 'infinity'];
  }
  async function createVolumes(spec) {
    for (const disk of spec.dataDisks) {
      if (volumes.has(disk.volume)) continue;
      await docker(['volume', 'create', '--label', 'globalstack.managed=compute-disk', ...workloadOwnerArgs(), disk.volume]);
      volumes.add(disk.volume);
    }
  }
  async function refreshAddress(machine) {
    for (const [ip, key] of addresses) if (key === machine.key) addresses.delete(ip);
    machine.ip = null;
    const networks = JSON.parse((await docker(['inspect', '--format', '{{json .NetworkSettings.Networks}}', machine.name])).stdout);
    const ip = networks?.[machine.network]?.IPAddress;
    if (ip) { machine.ip = ip; addresses.set(ip, machine.key); }
  }
  function forgetAddress(machine) {
    for (const [ip, key] of addresses) if (key === machine.key) addresses.delete(ip);
    machine.ip = null;
  }
  async function boot(machine) {
    const { script, skipped } = bootScript(machine.spec);
    const result = await copyAndRun(machine.name, script);
    machine.booted = true;
    machine.boot = { exitCode: result.exitCode, skipped, finishedAt: new Date().toISOString() };
    if (skipped.length) log({ surface: 'compute-cloud-init', id: machine.id, skipped });
  }
  async function start(machine) {
    await docker(['start', machine.name]);
    machine.state = 'running';
    await refreshAddress(machine);
    if (!machine.booted) await boot(machine);
  }
  async function stop(machine, state) {
    if (machine.state === 'running') await docker(['stop', '-t', '10', machine.name]);
    forgetAddress(machine);
    machine.state = state;
  }

  async function create(machine, spec, power) {
    const image = images[spec.image];
    if (!image) throw new Error(`No runtime image is mapped for ${spec.image}`);
    machine.name = `gs-vm-${randomUUID()}`;
    machine.network = `${machine.name}-network`;
    machine.spec = spec;
    machine.state = 'starting';
    machine.booted = false;
    try {
      machine.networkOwned = true;
      await docker(['network', 'create', '--label', 'globalstack.managed=compute-vm', ...workloadOwnerArgs(), machine.network]);
      await createVolumes(spec);
      machine.containerOwned = true;
      await docker(runArguments(machine, spec, image, power === 'running' ? 'run' : 'create'), { timeout: 600000 });
      if (power === 'running') {
        machine.state = 'running';
        await refreshAddress(machine);
        await boot(machine);
      } else {
        machine.state = power;
      }
    } catch (error) {
      if (!machine.booted) await dispose(machine).catch(cleanup => log({ surface: 'compute-runtime', id: machine.id, error: cleanup.message }));
      throw error;
    }
  }

  async function recreate(machine, spec, power) {
    const snapshot = `gs-vm-snapshot-${randomUUID()}`;
    await docker(['commit', '--change', 'LABEL globalstack.managed=compute-vm-snapshot', machine.name, snapshot]);
    machine.snapshots.push(snapshot);
    await docker(['rm', '-f', machine.name]);
    forgetAddress(machine);
    await createVolumes(spec);
    await docker(runArguments(machine, spec, snapshot, power === 'running' ? 'run' : 'create'));
    machine.spec = spec;
    machine.state = power === 'running' ? 'running' : power;
    if (power === 'running') await refreshAddress(machine);
  }

  async function dispose(machine) {
    forgetAddress(machine);
    if (machine.containerOwned) {
      await docker(['rm', '-f', machine.name]).catch(ignoreMissing(/No such container/i));
      machine.containerOwned = false;
    }
    for (const snapshot of machine.snapshots.splice(0)) await docker(['rmi', '-f', snapshot]).catch(error => log({ surface: 'compute-runtime', id: machine.id, error: error.message }));
    if (machine.networkOwned) {
      await docker(['network', 'rm', machine.network]).catch(ignoreMissing(/not found/i));
      machine.networkOwned = false;
    }
  }

  const sameDisks = (left, right) => JSON.stringify(left.dataDisks) === JSON.stringify(right.dataDisks);

  return {
    setImdsEndpoint(value) { endpoint = value; },
    ensure(id, spec, power) {
      const machine = entry(id);
      return serialize(machine, async () => {
        if (!dockerWorkloads) throw new DockerWorkloadsDisabledError('Azure virtual machines');
        try {
          if (!machine.containerOwned) {
            await create(machine, spec, power);
          } else if (!sameDisks(machine.spec, spec)) {
            await recreate(machine, spec, power);
            if (power === 'running' && !machine.booted) await boot(machine);
          } else {
            if (machine.spec.cpus !== spec.cpus || machine.spec.memoryMb !== spec.memoryMb) {
              const memory = `${spec.memoryMb}m`;
              await docker(['update', '--cpus', String(Math.min(spec.cpus, availableParallelism())), '--memory', memory, '--memory-swap', memory, machine.name]);
            }
            machine.spec = spec;
            if (power === 'running' && machine.state !== 'running') await start(machine);
            else if (power !== 'running') await stop(machine, power);
          }
          machine.error = null;
        } catch (error) {
          machine.state = 'failed';
          machine.error = String(error.message ?? error).slice(0, 2000);
          throw error;
        }
      });
    },
    restart(id) {
      const machine = entry(id);
      return serialize(machine, async () => {
        if (!machine.containerOwned) throw new Error('The VM container does not exist');
        await docker(['restart', '-t', '10', machine.name]);
        machine.state = 'running';
        await refreshAddress(machine);
      });
    },
    remove(id) {
      const machine = machines.get(lower(id));
      if (!machine) return Promise.resolve();
      return serialize(machine, async () => {
        await dispose(machine);
        machines.delete(machine.key);
      });
    },
    run(id, { script, env = {} }) {
      const machine = machines.get(lower(id));
      if (!machine) return Promise.reject(new Error('The VM container does not exist'));
      return serialize(machine, () => {
        if (machine.state !== 'running') throw new Error('The VM container is not running');
        return copyAndRun(machine.name, script, { env });
      });
    },
    runCustomScript(id, { script, commandToExecute, fileUris = [] }) {
      const machine = machines.get(lower(id));
      if (!machine) return Promise.reject(new Error('The VM container does not exist'));
      return serialize(machine, async () => {
        if (machine.state !== 'running') throw new Error('The VM container is not running');
        await docker(['exec', machine.name, 'mkdir', '-p', downloadDirectory]);
        const directory = await mkdtemp(join(temporaryDirectory, 'gs-cse-'));
        try {
          for (const uri of fileUris) {
            const url = new URL(uri);
            if (!['http:', 'https:'].includes(url.protocol)) throw new Error(`Unsupported file URI scheme ${url.protocol}`);
            const response = await fetchFile(url, { signal: AbortSignal.timeout(60000), outbound: { feature: 'virtualMachines', resourceId: id } });
            if (!response.ok) throw new Error(`Failed to download ${url.origin}${url.pathname}: HTTP ${response.status}`);
            const bytes = Buffer.from(await response.arrayBuffer());
            if (bytes.length > 64 * 1024 * 1024) throw new Error('Downloaded file exceeds 64 MiB');
            // Decode only the final URL segment so encoded separators never select another filename.
            const rawName = decodeURIComponent(url.pathname.split('/').at(-1));
            const name = !rawName || rawName === '.' || rawName === '..' || /[\/\\\0]/.test(rawName) ? 'download' : rawName;
            const file = join(directory, name);
            await writeFile(file, bytes, { mode: 0o600 });
            await docker(['cp', file, `${machine.name}:${downloadDirectory}/${name}`]);
          }
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
        const body = script ? unzip(Buffer.from(script, 'base64')).toString('utf8') : commandToExecute;
        return copyAndRun(machine.name, `cd ${downloadDirectory}\n${body}\n`);
      });
    },
    removeVolume(name) {
      if (!dockerWorkloads) return Promise.resolve();
      volumes.delete(name);
      return docker(['volume', 'rm', name]).then(() => undefined, error => {
        if (!/no such volume/i.test(`${error.stderr ?? ''}`)) log({ surface: 'compute-runtime', volume: name, error: error.message });
      });
    },
    status(id) {
      const machine = machines.get(lower(id));
      if (!machine) return { state: 'unmanaged' };
      return { state: machine.state, error: machine.error ?? null, ip: machine.ip ?? null, boot: machine.boot ?? null, container: machine.name ?? null };
    },
    callerFor(address) {
      const key = addresses.get(String(address ?? '').replace(/^::ffff:/, ''));
      return key ? machines.get(key)?.id ?? null : null;
    },
    async settle() { await Promise.all([...machines.values()].map(machine => machine.task.catch(() => {}))); },
    async dispose() {
      const failures = [];
      for (const machine of [...machines.values()]) {
        await serialize(machine, () => dispose(machine)).catch(error => failures.push(error));
        machines.delete(machine.key);
      }
      for (const volume of [...volumes]) await docker(['volume', 'rm', volume]).catch(error => failures.push(error));
      volumes.clear();
      if (failures.length) throw new AggregateError(failures, 'Compute runtime cleanup is incomplete');
    },
  };
}
