import { projectResults, rankDocuments } from './search-query.mjs';

const invalid = message => ({ error: { status: 400, code: 'InvalidRequestParameter', message } });
const unsupported = message => ({ error: { status: 501, code: 'NotImplemented', message } });
const cosine = (left, right) => {
  const dot = left.reduce((sum, value, i) => sum + value * right[i], 0);
  const norm = Math.hypot(...left) * Math.hypot(...right);
  return norm ? dot / norm : 0;
};
const text = value => (Array.isArray(value) ? value.join(' ') : typeof value === 'string' ? value : '');

// Local stand-in for the semantic ranker: Azure reranks the top 50 with a language model and reports
// a 0-4 rerankerScore. Here the top 50 are reordered by embedding similarity of the query to the
// configured prioritized fields, scaled to 0-4. Ordering and scores are not expected to match Azure.
export async function semanticSearch(index, request, { embed }) {
  if (typeof embed !== 'function') return unsupported('Semantic ranking needs a local embedding model; set GLOBALSTACK_LOCAL_MODELS_URL.');
  const semantic = index.definition.semantic ?? {};
  const name = request.semanticConfiguration ?? semantic.defaultConfiguration;
  if (!name) return invalid("A semanticConfiguration is required because the index has no default semantic configuration.");
  const configuration = semantic.configurations?.find(item => item.name === name);
  if (!configuration) return invalid(`The semantic configuration '${name}' is not defined in the index.`);
  if (typeof request.search !== 'string' || !request.search.trim() || request.search === '*') return invalid('Semantic ranking requires search text.');
  if (request.answers !== undefined) return unsupported('Semantic answers are not implemented by the local semantic ranker.');
  const captions = request.captions;
  if (captions !== undefined && !/^extractive(\|highlight-(true|false))?$/.test(captions)) return invalid("The captions parameter must be 'extractive' with an optional highlight setting.");
  const { semanticConfiguration, captions: _c, ...base } = request;
  const ranked = rankDocuments(index, { ...base, queryType: /~/.test(request.search) ? 'full' : 'simple' });
  if (ranked.error) return ranked;
  const prioritized = configuration.prioritizedFields ?? {};
  const fields = [prioritized.titleField?.fieldName, ...(prioritized.prioritizedContentFields ?? []).map(field => field.fieldName),
    ...(prioritized.prioritizedKeywordsFields ?? []).map(field => field.fieldName)].filter(Boolean);
  if (!fields.length) return invalid(`The semantic configuration '${name}' has no prioritized fields.`);
  const candidates = ranked.scored.slice(0, 50);
  const passages = candidates.map(({ document }) => fields.map(field => text(document[field])).filter(Boolean).join('\n').slice(0, 8000) || ' ');
  const vectors = candidates.length ? await embed([request.search, ...passages]) : [request.search];
  const reranked = candidates.map((entry, i) => ({ ...entry,
    rerankerScore: Math.round(4 * Math.max(0, cosine(vectors[0], vectors[i + 1])) * 1e6) / 1e6 }))
    .sort((left, right) => right.rerankerScore - left.rerankerScore);
  const terms = request.search.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const highlight = !captions?.endsWith('false');
  const caption = document => {
    const content = (prioritized.prioritizedContentFields ?? []).map(field => text(document[field.fieldName])).join(' ');
    const sentences = content.split(/(?<=[.!?])\s+/).filter(Boolean);
    const best = sentences.find(sentence => terms.some(term => sentence.toLowerCase().includes(term))) ?? sentences[0] ?? '';
    return [{ text: best, highlights: highlight ? best.replace(new RegExp(`\\b(${terms.join('|')})\\b`, 'gi'), '<em>$1</em>') : '' }];
  };
  return projectResults(index, request, reranked, entry => ({ '@search.rerankerScore': entry.rerankerScore,
    ...(captions ? { '@search.captions': caption(entry.document) } : {}) }));
}
