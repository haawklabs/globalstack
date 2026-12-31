import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compileCacheFolder } from '../../../apps/emulator/compile-cache.mjs';

const bin = fileURLToPath(new URL('../../../bin/globalstack.mjs', import.meta.url));
const posix = { skip: process.getuid ? false : 'no owner and mode on this platform' };

function home(t) {
  const directory = mkdtempSync(join(tmpdir(), 'gs-compile-cache-'));
  t.after(() => { chmodSync(directory, 0o700); rmSync(directory, { recursive: true, force: true }); });
  return directory;
}
const files = directory => readdirSync(directory, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).length;

async function startAndStop(env) {
  const child = spawn(process.execPath, [bin, 'start', '--random-ports'], { env: { PATH: process.env.PATH, GLOBALSTACK_IOTHUB_MQTT_PORT: 'off', ...env }, stdio: ['ignore', 'pipe', 'inherit'] });
  const exit = once(child, 'exit');
  const ready = new Promise(resolve => {
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; if (output.includes('is ready.')) resolve(true); });
  });
  try { assert.equal(await Promise.race([ready, exit.then(() => false)]), true, 'the emulator starts'); }
  finally { child.kill('SIGTERM'); await exit; }
}

test('the compile cache folder is private and below the folder of the CLI', posix, t => {
  const HOME = home(t);
  const folder = compileCacheFolder({ HOME });
  assert.equal(folder, join(HOME, '.globalstack', 'compile-cache'));
  for (const path of [folder, join(HOME, '.globalstack')]) assert.equal(statSync(path).mode & 0o777, 0o700, path);
  assert.equal(compileCacheFolder({ HOME }), folder, 'an existing private folder is used again');
});

test('no folder is made without a home directory or when the user decides about the cache', posix, t => {
  const HOME = home(t), before = process.cwd();
  process.chdir(HOME);
  t.after(() => process.chdir(before));
  for (const env of [{}, { HOME: '' }, { HOME: '.' }, { HOME: join(HOME, 'missing') }, { HOME, NODE_DISABLE_COMPILE_CACHE: '1' }, { HOME, NODE_COMPILE_CACHE: join(HOME, 'mine') }]) {
    assert.equal(compileCacheFolder(env), null, JSON.stringify(env));
  }
  assert.deepEqual(readdirSync(HOME), []);
});

test('a folder that another user could write is not used', posix, t => {
  for (const mode of [0o770, 0o707, 0o777]) {
    for (const part of ['', '.globalstack', '.globalstack/compile-cache']) {
      const HOME = home(t);
      mkdirSync(join(HOME, '.globalstack', 'compile-cache'), { recursive: true, mode: 0o700 });
      chmodSync(join(HOME, part), mode);
      assert.equal(compileCacheFolder({ HOME }), null, `${part || 'home'} ${mode.toString(8)}`);
    }
  }
});

test('a link in place of the folder is not followed', posix, t => {
  const HOME = home(t), elsewhere = home(t);
  mkdirSync(join(HOME, '.globalstack'), { mode: 0o700 });
  symlinkSync(elsewhere, join(HOME, '.globalstack', 'compile-cache'));
  assert.equal(compileCacheFolder({ HOME }), null);
});

test('a folder of another user is not used', posix, t => {
  const HOME = home(t), user = process.getuid();
  assert.ok(compileCacheFolder({ HOME }));
  t.mock.method(process, 'getuid', () => user + 1);
  assert.equal(compileCacheFolder({ HOME }), null);
});

test('start keeps compiled code, other commands leave nothing', { ...posix, timeout: 60000 }, async t => {
  const HOME = home(t);
  execFileSync(process.execPath, [bin, '--version'], { env: { PATH: process.env.PATH, HOME } });
  assert.deepEqual(readdirSync(HOME), []);
  await startAndStop({ HOME, NODE_DISABLE_COMPILE_CACHE: '1' });
  assert.equal(existsSync(join(HOME, '.globalstack')), false);
  await startAndStop({ HOME });
  assert.ok(files(join(HOME, '.globalstack', 'compile-cache')) > 50);
});

test('start works with a home directory that cannot be written', { ...posix, timeout: 60000 }, async t => {
  const HOME = home(t);
  chmodSync(HOME, 0o500);
  await startAndStop({ HOME });
  if (process.getuid() !== 0) assert.deepEqual(readdirSync(HOME), []);
  chmodSync(HOME, 0o700);
  mkdirSync(join(HOME, '.globalstack', 'compile-cache'), { recursive: true, mode: 0o700 });
  chmodSync(join(HOME, '.globalstack', 'compile-cache'), 0o500);
  await startAndStop({ HOME });
  chmodSync(join(HOME, '.globalstack', 'compile-cache'), 0o700);
});
