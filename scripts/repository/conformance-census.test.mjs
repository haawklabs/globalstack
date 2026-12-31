import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('the census accepts only shards that ran every test file once', t => {
  const script = fileURLToPath(new URL('./conformance-census.mjs', import.meta.url));
  const directory = mkdtempSync(join(tmpdir(), 'census-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const tests = join(directory, 'tests');
  const lists = join(directory, 'lists');
  mkdirSync(tests);
  mkdirSync(lists);
  for (const name of ['a', 'b', 'c']) writeFileSync(join(tests, `${name}.test.mjs`), `import test from 'node:test'; test('${name}', () => {});`);
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const run = args => spawnSync(process.execPath, args, { cwd: tests, env, encoding: 'utf8' });
  const shard = (index, list = index) => assert.equal(run(['--test', `--test-shard=${index}/2`, `--test-reporter=${script}`,
    `--test-reporter-destination=${join(lists, `files-${list}.txt`)}`, ...readdirSync(tests)]).status, 0);
  const census = () => run([script, tests, lists]);

  shard(1);
  assert.match(census().stderr, /^b\.test\.mjs ran 0 times, expected 1\n$/);
  assert.equal(census().status, 1);
  shard(2);
  assert.deepEqual([census().status, census().stdout], [0, 'All 3 test files ran once\n']);
  shard(2, 3);
  assert.match(census().stderr, /^b\.test\.mjs ran 2 times, expected 1\n$/);
  assert.equal(census().status, 1);

  rmSync(join(lists, 'files-3.txt'));
  rmSync(join(tests, 'b.test.mjs'));
  assert.match(census().stderr, /^b\.test\.mjs ran 1 times, expected 0\n$/);
  assert.equal(census().status, 1);
  for (const [folder, name] of [[lists, 'files-1.txt'], [lists, 'files-2.txt'], [tests, 'a.test.mjs'], [tests, 'c.test.mjs']]) rmSync(join(folder, name));
  assert.equal(census().status, 1);
});
