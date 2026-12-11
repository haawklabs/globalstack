import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { parse } from 'yaml';

const read = path => readFile(new URL(`../../${path}`, import.meta.url), 'utf8');
const actions = ['.github/actions/setup-globalstack/action.yml', '.github/actions/setup-globalstack/stop/action.yml'];

test('the setup action installs the version in package.json by default', async () => {
  const action = parse(await read(actions[0]));
  assert.equal(action.inputs.version.default, JSON.parse(await read('package.json')).version);
});

test('the setup actions run bash steps that take inputs from the environment only', async () => {
  for (const path of actions) {
    const { runs } = parse(await read(path));
    assert.equal(runs.using, 'composite');
    for (const step of runs.steps) {
      assert.equal(step.uses, undefined, `${path} uses another action`);
      assert.equal(step.shell, 'bash');
      assert.doesNotMatch(step.run, /\$\{\{/, `${path} interpolates an expression into a script`);
    }
  }
});

test('the setup scripts use only documented globalstack commands', async () => {
  const script = await read('.github/actions/setup-globalstack/start.sh');
  const { parseCli } = await import('../../apps/emulator/cli.mjs');
  assert.doesNotThrow(() => parseCli(['start', '--port', '4770', '--random-ports', '--tls']));
  assert.doesNotThrow(() => parseCli(['status', '--endpoint', 'http://127.0.0.1:4770']));
  assert.doesNotThrow(() => parseCli(['env', '--endpoint', 'http://127.0.0.1:4770']));
  const flags = new Set(script.match(/--[a-z][a-z-]+/g));
  assert.deepEqual([...flags].sort(), ['--endpoint', '--global', '--ignore-scripts', '--no-audit', '--no-fund', '--port', '--random-ports', '--tls']);
});
