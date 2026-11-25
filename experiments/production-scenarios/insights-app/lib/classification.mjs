import { createHash } from 'node:crypto';

export const sentiments = Object.freeze(['positive', 'neutral', 'negative']);
export const topics = Object.freeze(['billing', 'outage', 'onboarding', 'cancellation', 'feature-request']);
export const churnRisks = Object.freeze(['low', 'medium', 'high']);
export const summaryMaxChars = 280;

export const classificationSchema = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['sentiment', 'topic', 'churn_risk', 'summary'],
  properties: {
    sentiment: { type: 'string', enum: [...sentiments] },
    topic: { type: 'string', enum: [...topics] },
    churn_risk: { type: 'string', enum: [...churnRisks] },
    summary: { type: 'string' },
  },
});

export class ClassificationError extends Error {
  constructor(message) { super(message); this.code = 'classification-invalid'; }
}

// Validates model output against the strict schema; anything else is rejected rather than coerced.
export function parseClassification(text) {
  let value;
  try { value = typeof text === 'string' ? JSON.parse(text) : text; } catch { throw new ClassificationError('output is not JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ClassificationError('output is not an object');
  const keys = Object.keys(value).sort();
  if (JSON.stringify(keys) !== JSON.stringify(['churn_risk', 'sentiment', 'summary', 'topic'])) throw new ClassificationError(`unexpected fields ${keys.join(',')}`);
  if (!sentiments.includes(value.sentiment)) throw new ClassificationError('invalid sentiment');
  if (!topics.includes(value.topic)) throw new ClassificationError('invalid topic');
  if (!churnRisks.includes(value.churn_risk)) throw new ClassificationError('invalid churn_risk');
  if (typeof value.summary !== 'string' || !value.summary.trim()) throw new ClassificationError('invalid summary');
  return { sentiment: value.sentiment, topic: value.topic, churnRisk: value.churn_risk, summary: value.summary.trim().slice(0, summaryMaxChars) };
}

const instructions = 'Classify the customer call transcript. Personal data has been replaced with category placeholders. '
  + `Return sentiment (${sentiments.join(', ')}), topic (${topics.join(', ')}), churn_risk (${churnRisks.join(', ')}) `
  + 'and a one-sentence summary under 200 characters that contains no personal data.';

// The exact payload sent to the model. Its hash goes into the manifest, so it must be a pure function of the redacted text.
export function classificationPayload(redactedText, { model, maxOutputTokens = 200 }) {
  return {
    model,
    store: false,
    temperature: 0,
    max_output_tokens: maxOutputTokens,
    input: [{ role: 'system', content: instructions }, { role: 'user', content: redactedText }],
    text: { format: { type: 'json_schema', name: 'transcript_classification', strict: true, schema: classificationSchema } },
  };
}

export function embeddingPayload(redactedText, { model, dimensions = 768 }) {
  return { model, input: [redactedText], dimensions };
}

export const payloadSha256 = payload => createHash('sha256').update(JSON.stringify(payload)).digest('hex');

// Rough token estimate used to reserve budget before a call; settled with real usage afterwards.
export const estimateTokens = text => Math.ceil(String(text).length / 3) + 220;
