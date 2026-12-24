import assert from 'node:assert/strict';
import test from 'node:test';
import { compileQuery, CosmosQueryError, runQuery } from '../../azure-data-plane/src/cosmos-query.mjs';

const items = [{ id: 'a', tenantId: 't', kind: 'answer', latencyMs: 30 }, { id: 'b', tenantId: 't', kind: 'answer', latencyMs: 10 },
  { id: 'c', tenantId: 't', kind: 'abstain', latencyMs: 20 }];

test('equality filters, parameters, ordering and counts follow the supported subset', () => {
  const q = compileQuery({ query: 'SELECT * FROM c WHERE c.kind = @k ORDER BY c.latencyMs DESC', parameters: [{ name: '@k', value: 'answer' }] });
  assert.deepEqual(runQuery(q, items).map(item => item.id), ['a', 'b']);
  assert.deepEqual(runQuery(compileQuery({ query: "SELECT VALUE COUNT(1) FROM c WHERE c.kind = 'abstain'" }), items), [1]);
  assert.deepEqual(runQuery(compileQuery({ query: 'select * from root order by root.latencyMs' }), items).map(item => item.id), ['b', 'c', 'a']);
});

test('unsupported forms are explicit and missing parameters are bad requests', () => {
  for (const query of ['SELECT DISTINCT c.id FROM c', 'SELECT * FROM c WHERE c.kind IN (\'a\')', 'SELECT * FROM c JOIN t IN c.tags', 'SELECT * FROM c WHERE UNKNOWNFN(c.a)', 'SELECT c.kind FROM c GROUP BY c.kind']) {
    assert.throws(() => compileQuery({ query }), error => error.status === 501, query);
  }
  assert.throws(() => compileQuery({ query: 'SELECT * FROM c WHERE c.kind = @missing' }), error => error.status === 400);
});

test('IS_DEFINED without exactly one argument is a bad request', () => {
  for (const query of ['SELECT * FROM c WHERE IS_DEFINED()', 'SELECT * FROM c WHERE is_defined()', 'SELECT * FROM c WHERE IS_DEFINED(c.kind, c.id)']) {
    assert.throws(() => compileQuery({ query }), error => error instanceof CosmosQueryError && error.status === 400, query);
  }
  assert.deepEqual(runQuery(compileQuery({ query: 'SELECT * FROM c WHERE IS_DEFINED(c.kind)' }), [{ id: 'a', kind: 'x' }, { id: 'b' }]).map(item => item.id), ['a']);
});

test('field projection keeps only selected top-level properties and omits undefined ones', () => {
  const compiled = compileQuery({ query: 'SELECT c.id, c.outcome FROM c WHERE c.tenantId = @t ORDER BY c.id DESC', parameters: [{ name: '@t', value: 'a' }] });
  assert.deepEqual(runQuery(compiled, [{ id: '1', tenantId: 'a', outcome: 'x', extra: 1 }, { id: '2', tenantId: 'a' }, { id: '3', tenantId: 'b', outcome: 'y' }]),
    [{ id: '2' }, { id: '1', outcome: 'x' }]);
});
