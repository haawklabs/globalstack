import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Installs a packed tarball into an empty project and checks that the installed CLI starts and answers.
const [tarballArgument] = process.argv.slice(2);
if (!tarballArgument) {
  console.error('Usage: node scripts/repository/smoke-packed-tarball.mjs <tarball>');
  process.exit(2);
}
const tarball = resolve(tarballArgument);
const expected = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8')).version;
const project = await mkdtemp(join(tmpdir(), 'globalstack-pack-'));
const env = { PATH: process.env.PATH, HOME: process.env.HOME, npm_config_update_notifier: 'false' };
let child = null;
try {
  await writeFile(join(project, 'package.json'), `${JSON.stringify({ name: 'globalstack-pack-check', version: '0.0.0', private: true })}\n`);
  execFileSync('npm', ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', tarball], { cwd: project, env, stdio: ['ignore', 'ignore', 'inherit'] });
  const version = execFileSync('npx', ['--no-install', 'globalstack', '--version'], { cwd: project, env, encoding: 'utf8' }).trim();
  assert.equal(version, expected);
  console.log(`PASS: installed globalstack --version prints ${version}.`);

  // Started through the installed bin link, not npx, so the signal below reaches the emulator itself.
  child = spawn(join(project, 'node_modules', '.bin', 'globalstack'), ['start', '--random-ports'], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exit = once(child, 'exit');
  let stdout = '', stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const endpoint = await new Promise((resolveEndpoint, reject) => {
    const timer = setTimeout(() => reject(new Error(`Startup timed out: ${stderr}`)), 30000);
    child.stdout.on('data', chunk => {
      stdout += chunk;
      const match = stdout.match(/Health: (http:\/\/\S+)\/_globalstack\/health/);
      if (match) { clearTimeout(timer); resolveEndpoint(match[1]); }
    });
    exit.then(([code]) => { clearTimeout(timer); reject(new Error(`Startup exited with ${code}: ${stderr}`)); });
  });
  const health = await (await fetch(`${endpoint}/_globalstack/health`, { signal: AbortSignal.timeout(5000) })).json();
  assert.equal(health.status, 'ok');
  assert.equal(health.version, expected);
  assert.ok(health.endpoints.blob.port > 0);
  const status = execFileSync('npx', ['--no-install', 'globalstack', 'status', '--endpoint', endpoint], { cwd: project, env, encoding: 'utf8' });
  assert.match(status, new RegExp(`GlobalStack ${expected.replaceAll('.', '\\.')} is running`));
  console.log(`PASS: installed globalstack start answers health and status at ${endpoint} with ${Object.keys(health.endpoints).length} endpoints.`);
  child.kill('SIGTERM');
  const [code, signal] = await exit;
  child = null;
  assert.equal(signal, null);
  assert.equal(code, 0);
  console.log('PASS: SIGTERM stops the installed emulator with exit code 0.');
} finally {
  child?.kill('SIGKILL');
  await rm(project, { recursive: true, force: true });
}
