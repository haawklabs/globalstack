import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validatePullRequest } from './pr-policy.mjs';
import { hashDeniedToken } from './published-content.mjs';

const body = '## Why\nInvalid requests were accepted.\n\n## What changed\nReject malformed tags.\n\n## How it was tested\nRan the captured Azure replay suite.';
test('accepts a complete contributor PR and automated dependency branch', () => {
  assert.deepEqual(validatePullRequest({ title: 'fix(arm): reject invalid tags', body, head: 'fix/request-validation' }), []);
  assert.deepEqual(validatePullRequest({ title: 'build(deps): update yaml', body, head: 'dependabot/npm_and_yarn/yaml-2.9.0' }), []);
});
test('rejects missing content, unknown scope and invalid title conventions', () => {
  for (const title of ['Update things', 'fix(api): add validation', 'fix(arm): Add validation', 'fix: add validation.', `fix: ${'a'.repeat(73)}`]) {
    assert.ok(validatePullRequest({ title, body }).length > 0, title);
  }
  assert.equal(validatePullRequest({ title: 'fix: add validation', body: '## Why\n<!-- fill me -->\n## What changed\n\n## How it was tested\n' }).length, 3);
  assert.ok(validatePullRequest({ title: 'fix: add validation', body, head: 'my branch' }).length);
});
test('requires migration details for a breaking change', () => {
  assert.ok(validatePullRequest({ title: 'feat(arm)!: change resource IDs', body }).length);
  assert.deepEqual(validatePullRequest({ title: 'feat(arm)!: change resource IDs', body: `${body}\n\n## Breaking changes\nRegenerate local resource IDs before deployment.` }), []);
});
test('lets a verified Dependabot PR keep its generated long title', () => {
  const title = 'build(deps): bump ws from 8.21.0 to 8.23.0 in /experiments/production-scenarios/financial-app';
  const head = { ref: 'dependabot/npm_and_yarn/ws-8.23.0', repo: { id: 7 } };
  const dependabot = { title, body: '', head, base: { repo: { id: 7 } }, user: { login: 'dependabot[bot]', type: 'Bot' } };
  assert.deepEqual(validatePullRequest(dependabot), []);
  assert.ok(validatePullRequest({ ...dependabot, user: { login: 'someone', type: 'User' } }).length);
});

test('PR titles and descriptions must not contain unpublished terms', () => {
  const deniedHashes = new Set([hashDeniedToken('sampleterm')]);
  const body = '## Why\n\nReason.\n\n## What changed\n\nChange.\n\n## How it was tested\n\nTests.';
  const pr = { title: 'fix(arm): reject invalid tags', body, head: 'fix/tags' };
  assert.deepEqual(validatePullRequest(pr, { deniedHashes }), []);
  assert.match(validatePullRequest({ ...pr, body: body.replace('Reason.', 'Mentions SampleTerm.') }, { deniedHashes }).join('\n'), /does not publish/);
  assert.match(validatePullRequest({ ...pr, title: 'fix(arm): drop sampleterm wiring' }, { deniedHashes }).join('\n'), /does not publish/);
});

test('a verified Dependabot PR is checked by its title, not the upstream notes it quotes', () => {
  const deniedHashes = new Set([hashDeniedToken('sampleterm')]);
  const head = { ref: 'dependabot/npm_and_yarn/ws-8.23.0', repo: { id: 7 } };
  const dependabot = { title: 'build(deps): bump ws from 8.21.0 to 8.23.0', body: 'Release notes mention SampleTerm.', head,
    base: { repo: { id: 7 } }, user: { login: 'dependabot[bot]', type: 'Bot' } };
  assert.deepEqual(validatePullRequest(dependabot, { deniedHashes }), []);
  assert.match(validatePullRequest({ ...dependabot, title: 'build(deps): bump sampleterm' }, { deniedHashes }).join('\n'), /does not publish/);
  assert.match(validatePullRequest({ ...dependabot, user: { login: 'someone', type: 'User' } }, { deniedHashes }).join('\n'), /does not publish/);
});
