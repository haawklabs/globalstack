import { createHash } from 'node:crypto';
import { calculateFinancialMetric } from '../calculation.mjs';
import { accessFilter } from './chunking.mjs';

const ISSUERS = new Map([['example alpha research', 'alpha'], ['example beta research', 'beta']]);
const NAMES = new Map([...ISSUERS].map(([name, company]) => [company, name.replace(/\b\w/g, c => c.toUpperCase())]));
export class Refusal extends Error { constructor(outcome, reason) { super(reason); this.outcome = outcome; } }

// Planner: maps the question onto a bounded set of financial operations. It has no tools.
export function planQuestion(question) {
  const text = String(question).toLowerCase();
  const company = [...ISSUERS].find(([name]) => text.includes(name))?.[1];
  if (!company) throw new Refusal('abstain', 'The question does not name an issuer in the corpus.');
  if (/employee|people|headcount/.test(text) && /\badd\b|\bplus\b|\bsum\b/.test(text)) throw new Refusal('reject', 'Currency and unit mismatch.');
  const growth = /h([12]) revenue change from fy(20\d\d) to fy(20\d\d)/.exec(text);
  if (growth) return { company, operation: 'percentageChange', metric: 'revenue',
    selectors: [{ period: `FY${growth[3]} H${growth[1]}`, metric: 'revenue' }, { period: `FY${growth[2]} H${growth[1]}`, metric: 'revenue' }] };
  const period = /fy(20\d\d) h([12])/.exec(text);
  if (!period) throw new Refusal('abstain', 'The question does not name a reporting period.');
  const at = `FY${period[1]} H${period[2]}`;
  if (/operating margin/.test(text)) return { company, operation: 'percentageOf', metric: 'operatingMargin',
    selectors: [{ period: at, metric: 'operatingIncome' }, { period: at, metric: 'revenue' }] };
  for (const [pattern, metric] of [[/operating expenses/, 'expenses'], [/operating income/, 'operatingIncome'], [/revenue/, 'revenue']]) {
    if (pattern.test(text)) return { company, operation: 'value', metric, selectors: [{ period: at, metric }] };
  }
  throw new Refusal('abstain', `No ${/free cash flow/.test(text) ? 'free cash flow' : 'supported metric'} is present in the source corpus.`);
}

// Research agent: the only step that may call Search. The access filter is fixed by the caller.
export function researchAgent({ search, embed }) {
  return async function research({ plan, tenant, groups, question, trace }) {
    const vector = (await embed([question])).vectors[0];
    const found = [];
    for (const selector of plan.selectors) {
      const filter = `${accessFilter(tenant, groups)} and company eq '${plan.company}' and period eq '${selector.period}'`;
      const result = await search.query({ search: `${NAMES.get(plan.company)} ${selector.period} ${selector.metric}`, filter,
        vectorQueries: [{ kind: 'vector', vector, fields: 'contentVector', k: 10 }], queryType: 'semantic', semanticConfiguration: 'filings',
        top: 10, select: 'id,documentId,revision,page,kind,period,company,tenantId,acl,sourceSha256,chunkSha256,facts,content' });
      trace('research.search', { selector, hits: result.value.length, top: result.value.slice(0, 3).map(hit => ({ id: hit.id,
        score: hit['@search.score'], reranker: hit['@search.rerankerScore'] })) });
      found.push(...result.value);
    }
    return [...new Map(found.map(hit => [hit.id, hit])).values()];
  };
}

const chunkHash = hit => createHash('sha256').update(JSON.stringify([hit.id, hit.content, hit.facts, hit.sourceSha256])).digest('hex');

// Calculation agent: no network access; it reads facts only from retrieved, hash-checked chunks.
export function calculationAgent({ plan, chunks, tenant }) {
  const operands = plan.selectors.map(selector => {
    const tables = chunks.filter(hit => hit.kind === 'table' && hit.tenantId === tenant && hit.company === plan.company && hit.period === selector.period);
    if (!tables.length) throw new Refusal('abstain', `No accessible ${selector.period} filing was retrieved.`);
    const latest = Math.max(...tables.map(hit => hit.revision));
    const current = tables.filter(hit => hit.revision === latest);
    if (current.length !== 1) throw new Refusal('abstain', 'Conflicting evidence for the latest revision.');
    const [hit] = current;
    if (chunkHash(hit) !== hit.chunkSha256) throw new Refusal('abstain', `Chunk ${hit.id} failed its provenance check.`);
    const fact = JSON.parse(hit.facts).find(item => item.metric === selector.metric);
    if (!fact) throw new Refusal('abstain', `No ${selector.metric} is present in the source corpus.`);
    return { ...fact, period: selector.period, citation: { documentId: hit.documentId, page: hit.page }, sourceSha256: hit.sourceSha256, chunkId: hit.id };
  });
  if (plan.operation === 'value') {
    const [only] = operands;
    return { operation: 'value', value: only.value, unit: only.unit, currency: only.currency, period: only.period,
      citations: [only.citation], sources: [{ chunkId: only.chunkId, sourceSha256: only.sourceSha256 }] };
  }
  const result = calculateFinancialMetric({ operation: plan.operation, operands });
  return { ...result, sources: operands.map(item => ({ chunkId: item.chunkId, sourceSha256: item.sourceSha256 })) };
}

const describe = (plan, result) => {
  const name = NAMES.get(plan.company);
  if (plan.operation === 'percentageChange') return `${name} revenue changed by ${result.value}% from ${result.periods.previous} to ${result.periods.current}`;
  if (plan.metric === 'operatingMargin') return `${name} operating margin in ${result.period} was ${result.value}%`;
  return `${name} ${plan.metric === 'operatingIncome' ? 'operating income' : plan.metric} in ${result.period} was ${result.value} ${result.currency} ${result.unit}`;
};

// Synthesis agent: the only step that may call the chat model. It sees the computed result, never raw chunks.
export function synthesisAgent({ chat }) {
  return async function synthesize({ plan, result }) {
    const reference = describe(plan, result);
    const cites = [...new Set(result.citations.map(item => `[${item.documentId} p${item.page}]`))].join(' ');
    const reply = await chat([
      { role: 'system', content: 'You restate verified financial results. Write one sentence. Use only the numbers given, exactly as written. Do not add facts.' },
      { role: 'user', content: `Verified result: ${reference}.` }], { maxTokens: 80 });
    return { draft: reply.content.trim(), reference, citations: cites, model: reply.model, filtered: reply.filtered };
  };
}

// Numeric validation is independent of moderation: every number in the released text must come
// from the verified result or its periods. Otherwise the draft is replaced with the reference sentence.
export function validateNumbers(draft, reference, value) {
  // Labels such as H1 are not quantities; fiscal years keep their digits.
  const numbers = text => (String(text).replace(/\bFY(20\d\d)\b/g, ' $1').match(/(?<![A-Za-z\d.])-?\d+(?:,\d{3})*(?:\.\d+)?/g) ?? []).map(item => item.replaceAll(',', ''));
  const allowed = new Set(numbers(reference));
  const found = numbers(draft);
  const unsupported = found.filter(item => !allowed.has(item));
  const missing = found.includes(value) ? [] : [value];
  if (!draft || unsupported.length || missing.length) return { text: `${reference}.`, status: 'corrected', unsupported, missing };
  return { text: draft, status: 'passed', unsupported: [], missing: [] };
}

// Tools are granted per agent; any other call fails and is visible in telemetry.
export function grantTools(agent, granted, tools, trace) {
  return new Proxy({}, { get(_, name) {
    if (!granted.includes(name)) { trace('agent.denied-tool', { agent, tool: name }); throw new Error(`${agent} is not permitted to use ${String(name)}`); }
    return async (...args) => { trace('agent.tool', { agent, tool: name }); return tools[name](...args); };
  } });
}
export { NAMES as issuerNames };
