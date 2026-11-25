import { payloadSha256 } from './classification.mjs';

export const registeredPiiCategories = Object.freeze(['Person', 'PhoneNumber', 'Email', 'Address', 'CreditCardNumber']);
export const languageDocumentLimit = 5000;

export class PiiUnavailableError extends Error {
  constructor(message, status) { super(message); Object.assign(this, { code: 'pii-unavailable', status }); }
}

export function piiRequest(text) {
  if (typeof text !== 'string' || !text.length || text.length > languageDocumentLimit) throw new PiiUnavailableError('text is outside the Language document limit', 400);
  return {
    kind: 'PiiEntityRecognition',
    parameters: { modelVersion: 'latest', domain: 'none', piiCategories: [...registeredPiiCategories], loggingOptOut: true },
    analysisInput: { documents: [{ id: '1', language: 'en', text }] },
  };
}

// A deterministic backstop after Language redaction. Its hits are counted separately so the
// manifest still shows what the Language service itself detected.
const backstops = [
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, 'Email'],
  [/\b(?:\d[ -]?){13,16}\b/g, 'CreditCardNumber'],
  [/\+?\d(?:[ ().-]?\d){8,14}\b/g, 'PhoneNumber'],
];

export function applyBackstop(text) {
  let hits = 0, out = text;
  for (const [pattern, category] of backstops) out = out.replace(pattern, () => { hits++; return `[${category}]`; });
  return { text: out, hits };
}

// Reads a Language analyze-text response. Anything except a complete document result fails closed.
export function readPiiResult(body) {
  const document = body?.results?.documents?.[0];
  if (body?.kind !== 'PiiEntityRecognitionResults' || !document || typeof document.redactedText !== 'string' || !Array.isArray(document.entities)) {
    const error = body?.results?.errors?.[0]?.error;
    throw new PiiUnavailableError(`Language returned no redacted document${error?.code ? ` (${error.code})` : ''}`, 200);
  }
  const entityCounts = {};
  for (const entity of document.entities) entityCounts[entity.category] = (entityCounts[entity.category] ?? 0) + 1;
  return { redactedText: relabel(document.redactedText, document.entities), entityCounts, modelVersion: body.results.modelVersion ?? null };
}

// Category labels replace Language's character masks so the model sees structure, not data.
export function relabel(redacted, entities = []) {
  if (!entities.length) return redacted;
  let out = '', cursor = 0;
  for (const entity of [...entities].sort((a, b) => a.offset - b.offset)) {
    if (entity.offset < cursor) continue;
    out += redacted.slice(cursor, entity.offset) + `[${entity.category}]`;
    cursor = entity.offset + entity.length;
  }
  return out + redacted.slice(cursor);
}

export async function redactTranscript(text, { language }) {
  const result = await language.recognizePii(text);
  const backstop = applyBackstop(result.redactedText);
  return { redactedText: backstop.text, entityCounts: result.entityCounts, backstopHits: backstop.hits, modelVersion: result.modelVersion };
}

export function manifestEntry({ transcriptId, contentSha256, purpose, payload, entityCounts, backstopHits, correlationId }) {
  return { transcriptId, contentSha256, purpose, payloadSha256: payloadSha256(payload), entityCounts,
    entityTotal: Object.values(entityCounts).reduce((sum, value) => sum + value, 0), backstopHits, correlationId };
}
