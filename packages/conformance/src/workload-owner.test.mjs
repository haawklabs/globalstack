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
