import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { promisify } from 'node:util';
import { DockerWorkloadsDisabledError, dockerWorkloadsEnabled } from './docker-workloads.mjs';
import { workloadOwnerArgs } from './workload-owner.mjs';

const run = promisify(execFile);
const lower = value => String(value ?? '').toLowerCase();
const restartFlags = { Always: ['--restart', 'always'], OnFailure: ['--restart', 'on-failure'], Never: [] };
const dockerTime = value => value && !String(value).startsWith('0001-') ? new Date(value).toISOString() : null;

/**
 * Runs Azure container groups as Docker containers: one labelled container per group on its own labelled network.
 * The image, command, environment and limits come from the group; nothing here takes Docker flags, mounts or ports from ARM.
 */
export function createContainerGroupRuntime({ exec = run, dockerWorkloads = dockerWorkloadsEnabled(), pullTimeoutMs = 10 * 60 * 1000, log = () => {} } = {}) {
  const groups = new Map();
  const docker = (args, options = {}) => exec('docker', args, { timeout: 120000, maxBuffer: 16 * 1024 * 1024, ...options });
  const ignoreMissing = pattern => error => { if (!pattern.test(`${error.stderr ?? ''} ${error.message ?? ''}`)) throw error; };

  function entry(id) {
    const key = lower(id);
    if (!groups.has(key)) groups.set(key, { id, key, state: 'pending', task: Promise.resolve(), events: [], container: null });
    return groups.get(key);
  }
  function serialize(group, work) {
    const next = group.task.catch(() => {}).then(work);
    group.task = next;
    return next;
  }
  const record = (group, name, message) => group.events.push({ name, message, time: new Date().toISOString() });

  async function inspect(group) {
    if (!group.containerOwned) { group.container = null; return; }
    let state;
    try {
      state = JSON.parse((await docker(['inspect', group.name])).stdout)[0];
    } catch (error) {
      if (!/No such (object|container)/i.test(`${error.stderr ?? ''}`)) throw error;
      group.container = null;
      group.state = 'failed';
      group.error = 'The container was removed outside the emulator.';
      return;
    }
    group.container = {
      status: state.State.Status, exitCode: state.State.ExitCode, startedAt: dockerTime(state.State.StartedAt), finishedAt: dockerTime(state.State.FinishedAt),
      restartCount: state.RestartCount ?? 0, ip: state.NetworkSettings?.Networks?.[group.network]?.IPAddress || null,
    };
  }

  async function dispose(group) {
    if (group.containerOwned) {
      await docker(['rm', '-f', group.name]).catch(ignoreMissing(/No such container/i));
      group.containerOwned = false;
    }
    if (group.networkOwned) {
      await docker(['network', 'rm', group.network]).catch(ignoreMissing(/not found/i));
      group.networkOwned = false;
    }
    group.container = null;
  }

  async function create(group, spec) {
    group.name = `gs-container-group-${randomUUID()}`;
    group.network = `${group.name}-network`;
    group.spec = spec;
    group.state = 'starting';
    group.error = null;
    try {
      const present = await docker(['image', 'inspect', spec.image, '--format', '{{.Id}}']).then(() => true, () => false);
      if (!present) {
        record(group, 'Pulling', `pulling image "${spec.image}"`);
        await docker(['pull', '--quiet', spec.image], { timeout: pullTimeoutMs });
        record(group, 'Pulled', `Successfully pulled image "${spec.image}"`);
      }
      group.networkOwned = true;
      await docker(['network', 'create', '--label', 'globalstack.managed=container-group', ...workloadOwnerArgs(), group.network]);
      const memory = `${spec.memoryMb}m`;
      const [entrypoint, ...args] = spec.command ?? [];
      group.containerOwned = true;
      // Values travel through the docker client environment so secure values never appear in a process listing.
      await docker(['run', '-d', '--pull', 'never', '--name', group.name, '--network', group.network,
        '--label', 'globalstack.managed=container-group', '--label', `globalstack.resource-id=${group.key}`, '--label', `globalstack.container=${spec.name}`, ...workloadOwnerArgs(),
        '--cpus', String(Math.min(spec.cpu, availableParallelism())), '--memory', memory, '--memory-swap', memory, '--pids-limit', '4096',
        ...restartFlags[spec.restartPolicy], ...Object.keys(spec.env).flatMap(name => ['-e', name]),
        ...(entrypoint === undefined ? [] : ['--entrypoint', entrypoint]), spec.image, ...args], { env: { ...process.env, ...spec.env } });
      record(group, 'Started', 'Started container');
      group.state = 'running';
      await inspect(group);
    } catch (error) {
      await dispose(group).catch(cleanup => log({ surface: 'container-group-runtime', id: group.id, error: cleanup.message }));
      throw error;
    }
  }

  function guarded(group, work) {
    return serialize(group, async () => {
      try {
        if (!dockerWorkloads) throw new DockerWorkloadsDisabledError('Azure container groups');
        await work();
        group.error = null;
      } catch (error) {
        group.state = 'failed';
        group.error = String(error.stderr || error.message || error).trim().slice(0, 2000);
        throw error;
      }
    });
  }

  return {
    /** Starts the group's container, replacing a running one. spec: { name, image, command, env, cpu, memoryMb, restartPolicy }. */
    ensure(id, spec) {
      const group = entry(id);
      group.state = 'starting';
      return guarded(group, async () => {
        await dispose(group);
        await create(group, spec);
      });
    },
    stop(id) {
      const group = groups.get(lower(id));
      if (!group) return Promise.resolve();
      return guarded(group, async () => {
        if (group.containerOwned) await docker(['stop', '-t', '10', group.name]);
        // Docker would otherwise bring an Always container back after a daemon restart.
        if (group.containerOwned) await docker(['update', '--restart', 'no', group.name]);
        group.state = 'stopped';
        await inspect(group);
      });
    },
    restart(id) {
      const group = groups.get(lower(id));
      if (!group?.containerOwned) return Promise.reject(new Error('The container group has no container'));
      return guarded(group, async () => {
        await docker(['restart', '-t', '10', group.name]);
        record(group, 'Started', 'Started container');
        group.state = 'running';
        await inspect(group);
      });
    },
    remove(id) {
      const group = groups.get(lower(id));
      if (!group) return Promise.resolve();
      return serialize(group, async () => {
        await dispose(group);
        groups.delete(group.key);
      });
    },
    /** Current state read from Docker: { state, error, container, events }. state is unmanaged when the group never started here. */
    async status(id) {
      const group = groups.get(lower(id));
      if (!group) return { state: 'unmanaged' };
      if (group.state === 'running') await serialize(group, () => inspect(group)).catch(error => log({ surface: 'container-group-runtime', id: group.id, error: error.message }));
      return { state: group.state, error: group.error ?? null, container: group.container ? { ...group.container } : null, events: group.events.map(event => ({ ...event })), image: group.spec?.image ?? null };
    },
    /** stdout and stderr of the group's container in the order Docker recorded them; null when there is no container. */
    async logs(id, { timestamps = false } = {}) {
      const group = groups.get(lower(id));
      if (!group?.containerOwned) return null;
      const { stdout, stderr } = await docker(['logs', '--timestamps', group.name]);
      // The CLI returns the two streams separately; Docker's fixed-width timestamps restore their order.
      const lines = [stdout, stderr].flatMap(text => text.split('\n').filter(Boolean)).map((line, index) => ({ line, index }))
        .sort((left, right) => left.line.slice(0, 30) < right.line.slice(0, 30) ? -1 : left.line.slice(0, 30) > right.line.slice(0, 30) ? 1 : left.index - right.index);
      return lines.map(({ line }) => `${timestamps ? line : line.slice(line.indexOf(' ') + 1)}\n`).join('');
    },
    async settle() { await Promise.all([...groups.values()].map(group => group.task.catch(() => {}))); },
    async dispose() {
      const failures = [];
      for (const group of [...groups.values()]) {
        await serialize(group, () => dispose(group)).catch(error => failures.push(error));
        groups.delete(group.key);
      }
      if (failures.length) throw new AggregateError(failures, 'Container group runtime cleanup is incomplete');
    },
  };
}
