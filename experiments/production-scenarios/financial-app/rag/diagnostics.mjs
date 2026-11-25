import { accessFilter, embeddingDimensions } from './chunking.mjs';
import { ServiceError } from './http.mjs';

// Operator diagnostics for retrieval: the same query in keyword, vector, hybrid and semantic modes, plus
// an attempted upload of a wrong-sized vector, which the index must reject.
export async function searchDiagnostics({ search, openai, tenant, groups, query }) {
  const filter = accessFilter(tenant, groups);
  const vector = (await openai.embed([query])).vectors[0];
  const select = 'id,documentId,page,kind';
  const top = hits => hits.value.slice(0, 5).map(hit => ({ id: hit.id, score: hit['@search.score'], reranker: hit['@search.rerankerScore'] ?? null }));
  const vectorQuery = [{ kind: 'vector', vector, fields: 'contentVector', k: 5 }];
  const modes = {
    keyword: top(await search.query({ search: query, filter, select, top: 5 })),
    vector: top(await search.query({ vectorQueries: vectorQuery, filter, select, top: 5 })),
    hybrid: top(await search.query({ search: query, vectorQueries: vectorQuery, filter, select, top: 5 })),
    semantic: top(await search.query({ search: query, vectorQueries: vectorQuery, queryType: 'semantic', semanticConfiguration: 'filings', filter, select, top: 5 })),
  };
  let badVector;
  try {
    await search.upload([{ '@search.action': 'mergeOrUpload', id: `diagnostic-${tenant}`, tenantId: tenant, acl: groups, contentVector: [0.1, 0.2, 0.3] }]);
    badVector = { rejected: false };
  } catch (error) {
    badVector = error instanceof ServiceError ? { rejected: true, status: error.status, code: error.code ?? null } : { rejected: true, status: 0 };
  }
  return { query, dimensions: embeddingDimensions, modes, badVector };
}
