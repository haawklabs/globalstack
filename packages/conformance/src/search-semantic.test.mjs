import assert from 'node:assert/strict';
import test from 'node:test';
import { semanticSearch } from '../../azure-data-plane/src/search-semantic.mjs';

function index() {
  const fields = [{ name: 'key', type: 'Edm.String', key: true }, { name: 'title', type: 'Edm.String', searchable: true },
    { name: 'body', type: 'Edm.String', searchable: true }];
  return { fields, definition: { fields, semantic: { configurations: [{ name: 'default', prioritizedFields: {
    titleField: { fieldName: 'title' }, prioritizedContentFields: [{ fieldName: 'body' }] } }] } },
    documents: new Map([
      ['a', { key: 'a', title: 'Revenue', body: 'Revenue rose to 120 million. Costs were flat.' }],
      ['b', { key: 'b', title: 'Margin', body: 'Operating margin improved. Revenue was stable.' }],
      ['c', { key: 'c', title: 'Other', body: 'Unrelated narrative.' }],
    ]) };
}
// Embeds by keyword presence so the expected ordering is easy to reason about.
const embed = async texts => texts.map(text => [/margin/i.test(text) ? 1 : 0, /revenue/i.test(text) ? 1 : 0, 0.01]);

test('semantic queries rerank the base results and report reranker scores and captions', async () => {
  const result = await semanticSearch(index(), { search: 'margin', queryType: 'semantic', semanticConfiguration: 'default', captions: 'extractive' }, { embed });
  assert.deepEqual(result.body.value.map(item => item.key), ['b']);
  const top = result.body.value[0];
  assert.ok(top['@search.rerankerScore'] > 0 && top['@search.rerankerScore'] <= 4);
  assert.equal(top['@search.captions'][0].text, 'Operating margin improved.');
  assert.match(top['@search.captions'][0].highlights, /<em>margin<\/em>/);
  const both = await semanticSearch(index(), { search: 'revenue margin', queryType: 'semantic', semanticConfiguration: 'default' }, { embed });
  assert.deepEqual(both.body.value.map(item => item.key), ['b', 'a']);
  assert.equal(both.body.value[0]['@search.captions'], undefined);
});

test('semantic queries validate configuration, text and unsupported options', async () => {
  const run = request => semanticSearch(index(), { search: 'revenue', queryType: 'semantic', ...request }, { embed });
  assert.equal((await run({})).error.status, 400);
  assert.equal((await run({ semanticConfiguration: 'missing' })).error.status, 400);
  assert.equal((await run({ semanticConfiguration: 'default', search: '*' })).error.status, 400);
  assert.equal((await run({ semanticConfiguration: 'default', answers: 'extractive' })).error.status, 501);
  assert.equal((await semanticSearch(index(), { search: 'revenue', queryType: 'semantic', semanticConfiguration: 'default' }, {})).error.status, 501);
});
