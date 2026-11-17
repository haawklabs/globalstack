import assert from 'node:assert/strict';

function validateKey({ accountId, database, container, partition, id }) {
  assert.ok(typeof accountId === 'string' && /^\/subscriptions\/[a-f0-9-]+\/resourceGroups\/[^/]+\/providers\/Microsoft.DocumentDB\/databaseAccounts\/[^/]+$/i.test(accountId));
  for (const value of [database, container, id]) assert.match(value, /^[a-zA-Z0-9_-]{1,128}$/);
  assert.ok(typeof partition === 'string' && partition.length > 0 && Buffer.byteLength(partition) <= 2048);
}

// Storage only. Authentication, resource existence and partition authorization
// must be enforced by the HTTP router before calling this backend.
export function createCosmosItemStore({ pool }) {
  return {
    async initialize() {
      await pool.query(`CREATE TABLE IF NOT EXISTS globalstack_cosmos_items (
        account_id TEXT NOT NULL, database_id TEXT NOT NULL, container_id TEXT NOT NULL,
        partition_value TEXT NOT NULL, item_id TEXT NOT NULL, body JSONB NOT NULL,
        PRIMARY KEY (account_id, database_id, container_id, partition_value, item_id)
      )`);
    },
    async create(key, body) {
      validateKey(key);
      assert.ok(body && typeof body === 'object' && !Array.isArray(body) && body.id === key.id);
      const serialized = JSON.stringify(body);
      assert.ok(Buffer.byteLength(serialized) <= 65536, 'Cosmos item exceeds the supported byte limit');
      // A single autocommit statement acknowledges only after PostgreSQL commit.
      const result = await pool.query(`INSERT INTO globalstack_cosmos_items
        (account_id,database_id,container_id,partition_value,item_id,body)
        VALUES($1,$2,$3,$4,$5,$6::jsonb) ON CONFLICT DO NOTHING RETURNING body`,
      [key.accountId.toLowerCase(), key.database, key.container, key.partition, key.id, serialized]);
      return result.rows.length ? { created: true, body: result.rows[0].body } : { created: false };
    },
    async read(key) {
      validateKey(key);
      const result = await pool.query(`SELECT body FROM globalstack_cosmos_items
        WHERE account_id=$1 AND database_id=$2 AND container_id=$3 AND partition_value=$4 AND item_id=$5`,
      [key.accountId.toLowerCase(), key.database, key.container, key.partition, key.id]);
      return result.rows[0]?.body ?? null;
    },
    async deleteContainer({ accountId, database, container }) {
      validateKey({ accountId, database, container, partition: 'scope', id: 'scope' });
      await pool.query('DELETE FROM globalstack_cosmos_items WHERE account_id=$1 AND database_id=$2 AND container_id=$3',
        [accountId.toLowerCase(), database, container]);
    },
  };
}
