import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkFixtureIdentities, findIdentityProblems, isPlaceholderGuid } from './check-fixture-identities.mjs';
import { sanitizeText } from '../capture/capture-redaction.mjs';

const realLooking = '7c1e4f3a-2b9d-4e6f-9a1b-3c5d7e9f1a2b';

test('recognises placeholder GUIDs only', () => {
  for (const value of ['00000000-0000-0000-0000-000000000000', '00000000-0000-0000-0000-000000000005', '11111111-1111-1111-1111-111111111111',
    '22222222-2222-4222-8222-222222222222', '99999999-9999-9999-9999-999999999999']) {
    assert.equal(isPlaceholderGuid(value), true, value);
  }
  for (const value of [realLooking, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '00000000-0000-0000-0000-1234567890ab', 'not-a-guid']) {
    assert.equal(isPlaceholderGuid(value), false, value);
  }
});

test('flags identity keys, subscription and tenant segments, and real emails', () => {
  const bad = JSON.stringify({
    tenantId: realLooking,
    identity: { principalId: realLooking, oid: realLooking },
    id: `/subscriptions/${realLooking}/resourceGroups/rg`,
    managedBy: `/subscriptions/${realLooking}/resourceGroups/rg/providers/Microsoft.Web/sites/app`,
    authority: `https://login.example/tenants/${realLooking}/`,
    body: JSON.stringify({ clientId: realLooking }),
    createdBy: 'jane.doe@contoso.com',
  });
  const problems = findIdentityProblems(bad, 'case.json');
  for (const expected of ['tenantId', 'principalId', 'oid', 'clientId', '/subscriptions/', '/tenants/', 'email']) {
    assert.ok(problems.some(problem => problem.includes(expected)), expected);
  }
});

test('accepts placeholders, built-in role definitions and example emails', () => {
  const good = JSON.stringify({
    tenantId: '<tenant-id>',
    subscriptionId: '{subscriptionId}',
    principalId: '33333333-3333-4333-8333-333333333333',
    clientId: 'msi',
    id: '/subscriptions/00000000-0000-0000-0000-000000000000/providers/Microsoft.Authorization/roleDefinitions/b24988ac-6180-42a0-ab88-20f7382dd24c',
    location: 'https://management.azure.com/subscriptions/%3Csubscription-id%3E/operations',
    createdBy: 'user@example.com',
    owner: 'team@example.org',
  });
  assert.deepEqual(findIdentityProblems(good), []);
});

test('committed fixtures contain no real identities', async () => {
  assert.deepEqual(await checkFixtureIdentities(new URL('../..', import.meta.url).pathname), []);
});

test('a root without fixtures is rejected, not passed', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gs-fixture-identities-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(checkFixtureIdentities(root), /No fixture files found/);
  await mkdir(join(root, 'fixtures'));
  await writeFile(join(root, 'fixtures', 'case.json'), JSON.stringify({ tenantId: realLooking }));
  assert.deepEqual(await checkFixtureIdentities(root), ['fixtures/case.json:1: tenantId is not a placeholder']);
});

test('a value that is not valid percent-encoding is checked, not thrown', () => {
  assert.deepEqual(findIdentityProblems(JSON.stringify({ clientId: '100%' })), []);
  assert.equal(findIdentityProblems(JSON.stringify({ clientId: `${realLooking}%` })).length, 1);
});

test('a signed URL is reported unless it is redacted', () => {
  const url = value => JSON.stringify({ location: `https://management.azure.com/operations/1?t=1&c=${value}&s=${value}&h=${value}` });
  assert.equal(findIdentityProblems(url('Ab1-'.repeat(12))).length, 3);
  assert.deepEqual(findIdentityProblems(url('<redacted>')), []);
  assert.deepEqual(findIdentityProblems(sanitizeText(url('Ab1-'.repeat(12)))), []);
});
