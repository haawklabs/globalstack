import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

for (const [name, configuration] of [
  ['operator workspace', { GITHUB_ACTIONS: 'false' }],
  ['self-hosted runner', { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'self-hosted', RUNNER_OS: 'Linux' }],
  ['unexpected tool-cache location', { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted', RUNNER_OS: 'Linux', RUNNER_TOOL_CACHE: '/unexpected' }],
]) {
  test(`hosted runner cleanup rejects ${name} before executing cleanup commands`, () => {
    const result = spawnSync('bash', ['scripts/repository/prepare-hosted-runner.sh'], {
      env: { ...process.env, ...configuration }, encoding: 'utf8', timeout: 1000,
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Cleanup requires|Unexpected hosted tool-cache/);
  });
}


const hosted = { ...process.env, GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted',
  RUNNER_OS: 'Linux', RUNNER_TOOL_CACHE: '/opt/hostedtoolcache', RUNNER_TEMP: '/home/runner/work/_temp' };
for (const phase of ['prepare', 'finalize']) {
  test(`${phase} dry run exposes bounded cleanup without changing the filesystem`, () => {
    const result = spawnSync('bash', ['scripts/repository/prepare-hosted-runner.sh', phase, '--dry-run'], {
      env: hosted, encoding: 'utf8', timeout: 1000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /docker system prune --all --force --volumes/);
    if (phase === 'prepare') assert.match(result.stdout, /\/usr\/local\/lib\/android/);
    else {
      assert.doesNotMatch(result.stdout, /\/usr\/local\/lib\/android/);
      assert.match(result.stdout, /\/home\/runner\/work\/_temp\/claims-reproduction/);
      assert.doesNotMatch(result.stdout, /rm -rf -- \/home\/runner\/work\/_temp(?: |$)/);
    }
  });
}

test('unexpected temporary paths and invalid cleanup phases are rejected', () => {
  for (const [args, env] of [
    [['finalize'], { ...hosted, RUNNER_TEMP: '/' }],
    [['invalid', '--dry-run'], hosted],
  ]) {
    const result = spawnSync('bash', ['scripts/repository/prepare-hosted-runner.sh', ...args], { env, encoding: 'utf8', timeout: 1000 });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
  }
});
