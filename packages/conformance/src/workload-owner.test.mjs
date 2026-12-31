import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import test from 'node:test';
import { internalBridgeArgs, reclaimOrphanedWorkloads, workloadOwnerArgs } from '../../azure-data-plane/src/workload-owner.mjs';

const exited = async () => { const child = spawn(process.execPath, ['-e', '']); await new Promise(done => child.on('exit', done)); return child.pid; };

test('workloads carry an owner label for this host and process', () => {
  const [flag, label] = workloadOwnerArgs();
  assert.equal(flag, '--label');
  assert.match(label, new RegExp(`^globalstack\\.owner=${hostname().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/${process.pid}/`));
});

test('only workloads of a stopped GlobalStack process on this host are reclaimed', async () => {
  const self = workloadOwnerArgs()[1].split('=')[1], dead = await exited();
  const ticks = (() => { try { return readFileSync(`/proc/${process.pid}/stat`, 'utf8').split(') ').at(-1).split(' ')[19]; } catch { return null; } })();
  const containers = [['c-dead', `${hostname()}/${dead}/123`], ['c-self', self], ['c-remote', `elsewhere/${dead}/1`], ['c-malformed', 'not-an-owner'],
    ...(ticks ? [['c-reused', `${hostname()}/${process.pid}/${Number(ticks) + 1}`]] : [])];
  const networks = [['n-dead', `${hostname()}/${dead}/123`], ['n-self', self]];
  const removed = [];
  const exec = async (command, args) => {
    assert.equal(command, 'docker');
    if (args[0] === 'ps') return { stdout: containers.map(([id, label]) => `${id} ${label}`).join('\n') };
    if (args[0] === 'network' && args[1] === 'ls') return { stdout: networks.map(([id, label]) => `${id} ${label}`).join('\n') };
    removed.push(args.at(-1)); return { stdout: '' };
  };
  const result = await reclaimOrphanedWorkloads({ exec });
  assert.deepEqual(result.containers.sort(), ['c-dead', ...(ticks ? ['c-reused'] : [])].sort(), 'a reused PID with a different start time is not the owner');
  assert.deepEqual(result.networks, ['n-dead']);
  assert.ok(!removed.some(id => ['c-self', 'c-remote', 'c-malformed', 'n-self'].includes(id)));
});

test('internal Docker bridges select the corresponding host input policy', () => {
  for (const platform of [false, true]) {
    const [flag, option, name] = internalBridgeArgs({ platform });
    assert.deepEqual([flag, option], ['--internal', '--opt']);
    assert.match(name, platform
      ? /^com\.docker\.network\.bridge\.name=gsw-a-[a-f0-9]{9}$/
      : /^com\.docker\.network\.bridge\.name=gsw-s-[a-f0-9]{9}$/);
  }
});

test('Docker reclaims a killed owner and leaves a live sibling running', {
  skip: !process.env.GLOBALSTACK_OWNER_TEST_IMAGE, timeout: 90000,
}, async t => {
  const { execFile } = await import('node:child_process');
  const { once } = await import('node:events');
  const { randomUUID } = await import('node:crypto');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  const docker = async (...args) => (await run('docker', args, { timeout: 15000 })).stdout.trim();
  const label = 'globalstack.test=' + randomUUID();
  const module = new URL('../../azure-data-plane/src/workload-owner.mjs', import.meta.url);
  const owner = spawn(process.execPath, ['--input-type=module', '-e',
    `import { workloadOwnerArgs } from '${module}'; process.send(workloadOwnerArgs()); setInterval(() => {}, 1000)`],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  t.after(() => { if (owner.exitCode === null && !owner.signalCode) owner.kill(); });
  const [args] = await once(owner, 'message');
  const allowed = new Set();
  async function start(flags) {
    const network = 'gs-test-' + randomUUID();
    await docker('network', 'create', '--internal', '--label', label, ...flags, network);
    t.after(() => docker('network', 'rm', network).catch(() => {}));
    const net = await docker('network', 'inspect', '-f', '{{.Id}}', network);
    const id = await docker('run', '--pull=never', '-d', '--label', label, ...flags, '--network', network,
      '--entrypoint', 'node', process.env.GLOBALSTACK_OWNER_TEST_IMAGE, '-e', 'setInterval(() => {}, 1000)');
    t.after(() => docker('rm', '-f', id).catch(() => {}));
    for (const value of [net, id]) allowed.add(value.slice(0, 12));
    return { containers: [id.slice(0, 12)], networks: [net.slice(0, 12)] };
  }
  const dead = await start(args);
  const live = await start(workloadOwnerArgs());
  const exit = once(owner, 'exit');
  owner.kill('SIGKILL');
  await exit;
  // Scope discovery and deletion to this test even on a shared daemon.
  const exec = async (cmd, argv, opts) => {
    if (argv.includes('--format')) return run(cmd, [...argv, '--filter', 'label=' + label], opts);
    assert.ok(allowed.has(argv.at(-1)));
    return run(cmd, argv, opts);
  };
  assert.deepEqual(await reclaimOrphanedWorkloads({ exec }), dead);
  assert.equal(await docker('inspect', '-f', '{{.State.Running}}', live.containers[0]), 'true');
  assert.deepEqual(await reclaimOrphanedWorkloads({ exec }), { containers: [], networks: [] });
});

test('managed bridges refuse missing policy, unexpected context and permissive rules', { skip: process.platform !== 'linux' && 'the host policy needs Linux' }, async () => {
  const { checkBridgePolicy } = await import('../../azure-data-plane/src/bridge-policy.mjs');
  const execute = async (_file, [command]) => ({ stdout: command === 'context' ? 'unix:///var/run/docker.sock'
    : command === 'info' ? hostname() : 'table inet globalstack_workloads { }' });
  await assert.rejects(checkBridgePolicy({ env: {}, execute }), /Managed/);
  await assert.rejects(checkBridgePolicy({ env: { DOCKER_HOST: 'tcp://example.invalid' }, execute }), /local Linux/);
  await assert.rejects(checkBridgePolicy({ env: { GLOBALSTACK_WORKLOAD_GATEWAY: 'yes' }, execute }), /local Linux/);
  await checkBridgePolicy({ env: { GLOBALSTACK_WORKLOAD_GATEWAY: 'trusted' }, execute: assert.fail });
});
