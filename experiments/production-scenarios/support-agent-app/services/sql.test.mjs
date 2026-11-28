import assert from 'node:assert/strict';
import test from 'node:test';
import { tokenRenewalTime } from './sql.mjs';

test('the SQL pool renews from the token expiry, not an assumed lifetime', () => {
  const now = 1_000_000;
  assert.equal(tokenRenewalTime(now, now + 3600_000), now + 3300_000);
  assert.equal(tokenRenewalTime(now, now + 300_000), now + 150_000);
  assert.ok(tokenRenewalTime(now, now + 60_000) > now);
});
