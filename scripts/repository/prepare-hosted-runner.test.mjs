import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
      assert.match(result.stdout, /\/home\/runner\/work\/_temp\/globalstack-ci/);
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

for (const failure of ['container-remove', 'container-list']) {
  test(`finalize attempts remaining cleanup and fails the job after ${failure} fails`, () => {
    const directory = mkdtempSync(join(tmpdir(), 'globalstack-cleanup-test-'));
    const log = join(directory, 'commands');
    try {
      // Intercept every timeout invocation. No Docker or deletion command runs.
      writeFileSync(join(directory, 'timeout'), `#!/bin/bash
printf '%s\\n' "$*" >> "$CLEANUP_TEST_LOG"
if [[ "$*" == *'docker ps '* ]]; then
  [[ "$CLEANUP_TEST_FAILURE" == container-list ]] && exit 1
  printf '%s\\n' aaaaaaaaaaaa bbbbbbbbbbbb
fi
if [[ "$*" == *'docker rm -f aaaaaaaaaaaa' && "$CLEANUP_TEST_FAILURE" == container-remove ]]; then exit 1; fi
exit 0
`, { mode: 0o755 });
      const result = spawnSync('bash', ['scripts/repository/prepare-hosted-runner.sh', 'finalize'], {
        env: { ...hosted, PATH: `${directory}:${process.env.PATH}`, CLEANUP_TEST_LOG: log, CLEANUP_TEST_FAILURE: failure },
        encoding: 'utf8', timeout: 2000,
      });
      assert.equal(result.status, 1, result.stderr);
      const commands = readFileSync(log, 'utf8');
      if (failure === 'container-remove') assert.match(commands, /docker rm -f bbbbbbbbbbbb/);
      assert.match(commands, /rm -rf -- \/home\/runner\/work\/_temp\/globalstack-ci/);
      assert.match(commands, /docker system prune --all --force --volumes/);
      assert.match(commands, /docker volume prune --all --force/);
      assert.equal(commands.trim().split('\n').at(-1), '--kill-after=10s 120s df -h .');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

for (const [free, status] of [['20G', 0], ['5G', 1]]) {
  test(`prepare tolerates a timed-out removal only with enough free space (${free})`, () => {
    const directory = mkdtempSync(join(tmpdir(), 'globalstack-cleanup-test-'));
    try {
      writeFileSync(join(directory, 'timeout'), '#!/bin/bash\nexit 124\n', { mode: 0o755 });
      writeFileSync(join(directory, 'df'), `#!/bin/bash\nprintf 'Avail\\n ${free}\\n'\n`, { mode: 0o755 });
      const result = spawnSync('bash', ['scripts/repository/prepare-hosted-runner.sh', 'prepare'], {
        env: { ...hosted, PATH: `${directory}:${process.env.PATH}` }, encoding: 'utf8', timeout: 5000,
      });
      assert.equal(result.status, status, result.stderr);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}
