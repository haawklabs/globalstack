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

test('a run reclaims only its exact stopped owner, with containers before networks', async () => {
  const pid = 2 ** 31 - 2, owner = `${hostname()}/${pid}/123`;
  const [flag, liveLabel] = workloadOwnerArgs();
  assert.equal(flag, '--label');
  const live = liveLabel.split('=')[1];
  const removed = [];
  const exec = async (_command, args) => {
    if (args.includes('--format')) {
      const prefix = args[0] === 'ps' ? 'c' : 'n';
      return { stdout: [`${prefix}-own ${owner}`, `${prefix}-old ${hostname()}/${pid}/122`,
        `${prefix}-other ${hostname()}/${pid + 1}/123`, `${prefix}-live ${live}`, `${prefix}-remote elsewhere/${pid}/123`].join('\n') };
    }
    removed.push(args.at(-1));
    return { stdout: '' };
  };
  assert.deepEqual(await reclaimOrphanedWorkloads({ exec, onlyOwner: owner }), { containers: ['c-own'], networks: ['n-own'] });
  assert.deepEqual(removed, ['c-own', 'n-own']);
  assert.deepEqual(await reclaimOrphanedWorkloads({ exec, onlyOwner: live }), { containers: [], networks: [] });
  assert.deepEqual(removed, ['c-own', 'n-own']);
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

test('each host policy refusal has its own code and stops at its check', { skip: process.platform !== 'linux' && 'the host policy needs Linux' }, async () => {
  const { checkBridgePolicy, HostPolicyError } = await import('../../azure-data-plane/src/bridge-policy.mjs');
  // As nft lists the installed table.
  const rendered = `table inet globalstack_workloads {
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
  }`;
  async function check({ cgroup = '0::/globalstack', env = {}, endpoint = 'unix:///var/run/docker.sock', daemon = hostname(), nft = 'table inet globalstack_workloads { }' } = {}) {
    const commands = [];
    const execute = async (file, args, options) => {
      if (file === 'docker') { commands.push(args[0]); return { stdout: args[0] === 'context' ? endpoint : daemon }; }
      commands.push('nft');
      assert.equal(options.env.LC_ALL, 'C', 'the answer of nft is read in English');
      if (nft instanceof Error) throw nft;
      return { stdout: nft };
    };
    const readCgroup = async () => { if (cgroup instanceof Error) throw cgroup; return `${cgroup}\n`; };
    const error = await checkBridgePolicy({ env, execute, platform: true, readCgroup }).then(() => null, value => value);
    if (error) assert.ok(error instanceof HostPolicyError && error.name === 'HostPolicyError', String(error));
    return [error?.code ?? null, commands.join(' ')];
  }
  const all = 'context info nft';
  assert.deepEqual(await check({ cgroup: '0::/user.slice' }), ['WORKLOAD_CGROUP_REQUIRED', '']);
  assert.deepEqual(await check({ cgroup: '0::/globalstack-other' }), ['WORKLOAD_CGROUP_REQUIRED', '']);
  assert.deepEqual(await check({ cgroup: new Error('unreadable') }), ['WORKLOAD_CGROUP_UNREADABLE', '']);
  assert.deepEqual(await check({ env: { DOCKER_CONTEXT: 'remote' } }), ['WORKLOAD_HOST_INVALID', '']);
  assert.deepEqual(await check({ endpoint: 'tcp://example.invalid' }), ['WORKLOAD_HOST_INVALID', 'context info']);
  assert.deepEqual(await check({ daemon: 'another-host' }), ['WORKLOAD_HOST_INVALID', 'context info']);
  const failed = (stderr, code = 1) => Object.assign(new Error('Command failed'), { stderr, code });
  const answer = 'Error: No such file or directory\nlist table inet globalstack_workloads\n                ^^^^^^^^^^^^^^^^^^^^^\n';
  for (const env of [{}, { GLOBALSTACK_WORKLOAD_GATEWAY: 'verify-sudo' }]) {
    for (const text of [answer, answer.replace('Error: ', 'Error: Could not process rule: ')]) assert.deepEqual(await check({ env, nft: failed(text) }), ['WORKLOAD_POLICY_MISSING', all]);
    for (const nft of [failed('', 'ENOENT'), failed('sudo: a password is required\n'), failed('sudo: /usr/sbin/nft: command not found\n'),
      failed('sudo: unable to execute /usr/sbin/nft: No such file or directory\n'), failed('Error: Could not process rule: Operation not permitted\n'),
      failed('Error: No such file or directory\n'), failed('Error: Could not process rule: No such file or directory\n'), failed('netlink: Error: cache initialization failed: No such file or directory\n'),
      Object.assign(failed(''), { killed: true, signal: 'SIGTERM' })]) {
      assert.deepEqual(await check({ env, nft }), ['WORKLOAD_POLICY_UNREADABLE', all], nft.stderr);
    }
  }
  assert.deepEqual(await check(), ['WORKLOAD_POLICY_MISMATCH', all]);
  const [first, second] = ['      iifname "gsw-a-*" jump platform\n', '      iifname "gsw-s-*" jump backend\n'];
  assert.ok(rendered.includes(first + second));
  assert.deepEqual(await check({ nft: rendered.replace(first + second, second + first) }), ['WORKLOAD_POLICY_MISMATCH', all]);
  assert.deepEqual(await check({ nft: rendered, cgroup: '0::/globalstack/scenario' }), [null, all]);
});
