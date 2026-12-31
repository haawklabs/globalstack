import { readdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const directory = 'packages/conformance/src';
const files = (await readdir(new URL(`../../${directory}/`, import.meta.url)))
  .filter(name => name.endsWith('.test.mjs'))
  .sort()
  .map(name => `${directory}/${name}`);
const limit = Number(process.env.GLOBALSTACK_TEST_CONCURRENCY);
const concurrency = Math.max(2, Math.min(4, availableParallelism(), Number.isInteger(limit) && limit > 0 ? limit : 4));
const child = spawn(process.execPath, ['--test', `--test-concurrency=${concurrency}`, ...process.argv.slice(2).filter(value => value !== '--docker'), ...files], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, ...(process.argv.includes('--docker') ? { GLOBALSTACK_TEST_DOCKER: '1', GLOBALSTACK_ENABLE_DOCKER_WORKLOADS: '1' } : { GLOBALSTACK_TEST_DOCKER: '0' }) },
});
child.on('error', error => { console.error(error.message); process.exitCode = 1; });
child.on('exit', code => { process.exitCode = code ?? 1; });
