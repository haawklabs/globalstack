import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../bundle-runtime/src/native-deploy-bicep-cli.mjs', import.meta.url));

async function freePort() {
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  return port;
}

test('the Bicep deploy helper writes a FAIL report when the az command is missing', { timeout: 60000 }, async t => {
  const work = await mkdtemp(join(tmpdir(), 'globalstack-bicep-cli-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  // The project and the only PATH entry live outside the repository, and the PATH entry is empty, so no az can be found.
  const project = join(work, 'project'), emptyBin = join(work, 'bin');
  await mkdir(join(project, 'lib'), { recursive: true });
  await mkdir(emptyBin);
  const env = { PATH: emptyBin, HOME: work, GLOBALSTACK_NATIVE_CLI_PORT: String(await freePort()) };
  const result = await new Promise(resolve => {
    execFile(process.execPath, [script, project], { env, cwd: work, timeout: 45000 },
      (error, stdout, stderr) => resolve({ code: error ? (error.code ?? error.signal) : 0, stdout, stderr }));
  });

  assert.doesNotMatch(result.stderr, /Unhandled 'error' event/);
  assert.equal(result.code, 1, result.stderr);
  const files = await readdir(project);
  assert.ok(files.includes('native-cli-report.json'), `files written: ${files.join(', ')}`);
  const report = JSON.parse(await readFile(join(project, 'native-cli-report.json'), 'utf8'));
  assert.equal(report.status, 'FAIL');
  assert.equal(report.stage, 'az bicep build');
  assert.match(report.stderr, /spawn az ENOENT/);
  assert.deepEqual(JSON.parse(result.stdout), report);
});
