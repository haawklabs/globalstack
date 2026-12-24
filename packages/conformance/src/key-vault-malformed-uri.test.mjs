import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { KeyVaultRouter } from '../../azure-data-plane/src/key-vault-router.mjs';

test('Key Vault inspection route returns 400 on malformed percent-encoding', async t => {
  const router = new KeyVaultRouter();
  const server = createServer(router.handler());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const res = await fetch(`http://127.0.0.1:${server.address().port}/_globalstack/key-vault/vaults/%E0%A4%A/secrets`);
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'BadParameter');
});
