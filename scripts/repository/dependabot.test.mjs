import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isDependabotPullRequest } from './dependabot.cjs';
import { validatePullRequest } from './pr-policy.mjs';
import policy from './accepted-issue.cjs';

const repo = { owner: 'example', repo: 'project' };
const dependabot = {
  title: 'ci(deps): bump actions/upload-artifact from 4.6.2 to 7.0.2',
  body: 'Bumps actions/upload-artifact from 4.6.2 to 7.0.2.',
  user: { login: 'dependabot[bot]', type: 'Bot' },
  head: { ref: 'dependabot/github_actions/actions/upload-artifact-7.0.2', repo: { id: 123 } },
  base: { repo: { id: 123 } },
};
const github = { rest: { repos: {
  getCollaboratorPermissionLevel: async () => ({ data: { permission: 'read' } }),
} } };

test('verified Dependabot updates need neither human sections nor an accepted issue', async () => {
  assert.equal(isDependabotPullRequest(dependabot), true);
  assert.deepEqual(validatePullRequest(dependabot), []);
  // No permission or issue API calls are needed for verified Dependabot metadata.
  assert.equal((await policy.evaluate({}, repo, dependabot)).state, 'success');
});

test('other authors, forks, and incomplete metadata retain both requirements', async () => {
  const variants = [
    { user: { login: 'contributor', type: 'User' } },
    { user: { login: 'renovate[bot]', type: 'Bot' } },
    { user: { login: 'dependabot[bot]', type: 'User' } },
    { user: { login: 'dependabot[bot]' } },
    { head: { ...dependabot.head, repo: { id: 456 } } },
    { head: { ...dependabot.head, repo: null } },
    { head: { ...dependabot.head, ref: 'fix/dependency' } },
    { head: { ...dependabot.head, ref: 'dependabot/' } },
    { head: dependabot.head.ref },
    { base: { repo: {} }, head: { ref: dependabot.head.ref, repo: {} } },
    { base: null },
  ];
  for (const variant of variants) {
    const pr = { ...dependabot, ...variant };
    assert.equal(isDependabotPullRequest(pr), false, JSON.stringify(variant));
    assert.ok(validatePullRequest(pr).some(error => error.includes('"Why"')));
    assert.equal((await policy.evaluate(github, repo, pr)).state, 'failure');
  }
  assert.equal(isDependabotPullRequest({}), false);
});

test('package names and NuGet subjects keep their case', async () => {
  for (const [ref, title] of [
    ['dependabot/nuget/scripts/e2e/second-container/dotnet/Azure.Identity-1.21.0', 'build(deps): Bump Azure.Identity from 1.17.1 to 1.21.0'],
    ['dependabot/maven/scripts/e2e/second-container/java/io.netty-netty-bom-4.2.22.Final', 'build(deps): bump io.netty:netty-bom from 4.1.142.Final to 4.2.22.Final in /scripts/e2e/second-container/java'],
  ]) {
    const pr = { ...dependabot, title, head: { ...dependabot.head, ref } };
    assert.equal(isDependabotPullRequest(pr), true);
    assert.deepEqual(validatePullRequest(pr), []);
    assert.equal((await policy.evaluate({}, repo, pr)).state, 'success');
    const human = { ...pr, body: '## Why\n\nA\n\n## What changed\n\nB\n\n## How it was tested\n\nC', user: { login: 'contributor', type: 'User' } };
    assert.ok(validatePullRequest(human).length > 0);
  }
});

test('Dependabot still must satisfy title conventions, apart from the length and subject case it does not choose', () => {
  for (const title of ['Update dependencies', 'Build(deps): update actions', 'ci(Deps): update actions', 'ci(deps): -update actions']) {
    assert.ok(validatePullRequest({ ...dependabot, title }).length > 0);
  }
  assert.deepEqual(validatePullRequest({ ...dependabot, title: 'ci(deps): Update actions' }), []);
  assert.deepEqual(validatePullRequest({ ...dependabot, title: `ci(deps): ${'a'.repeat(73)}` }), []);
});

test('PR policy CLI uses PR author metadata rather than the workflow actor', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dependabot-policy-'));
  const eventPath = join(directory, 'event.json');
  try {
    for (const [user, sender, expected] of [
      [dependabot.user, { login: 'maintainer' }, 0],
      [{ login: 'contributor', type: 'User' }, dependabot.user, 1],
    ]) {
      await writeFile(eventPath, JSON.stringify({ pull_request: { ...dependabot, user }, sender }));
      const result = spawnSync(process.execPath, [fileURLToPath(new URL('./pr-policy.mjs', import.meta.url))], {
        env: { ...process.env, GITHUB_EVENT_PATH: eventPath, GITHUB_ACTOR: sender.login }, encoding: 'utf8',
      });
      assert.equal(result.status, expected, result.stderr);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
