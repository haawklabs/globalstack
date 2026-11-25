import { createHash } from 'node:crypto';

export const transcriptPrefix = 'transcripts/';
const idPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const correlationFor = (transcriptId, etag) => createHash('sha256').update(`${transcriptId}:${etag ?? ''}`).digest('hex').slice(0, 32);

export function transcriptIdFor(blobName) {
  if (!blobName.startsWith(transcriptPrefix) || !blobName.endsWith('.json')) return null;
  const id = blobName.slice(transcriptPrefix.length, -'.json'.length);
  return idPattern.test(id) ? id : null;
}

// Reads an Event Grid blob event for the landing container. Anything else is ignored, not retried.
export function blobEvent(event, { storageAccount, container }) {
  if (!['Microsoft.Storage.BlobCreated', 'Microsoft.Storage.BlobDeleted'].includes(event?.eventType)) return null;
  const prefix = `/blobServices/default/containers/${container}/blobs/`;
  if (typeof event.subject !== 'string' || !event.subject.startsWith(prefix)) return null;
  if (!String(event.topic ?? '').toLowerCase().endsWith(`/storageaccounts/${storageAccount.toLowerCase()}`)) return null;
  const blobName = decodeURIComponent(event.subject.slice(prefix.length));
  const transcriptId = transcriptIdFor(blobName);
  if (!transcriptId) return null;
  const deleted = event.eventType === 'Microsoft.Storage.BlobDeleted';
  const etag = deleted ? null : String(event.data?.eTag ?? '').replace(/"/g, '') || null;
  return { transcriptId, blobName, deleted, etag, eventId: String(event.id ?? ''), sequencer: event.data?.sequencer ?? null,
    correlationId: correlationFor(transcriptId, deleted ? `delete:${event.data?.sequencer ?? event.id}` : etag) };
}

export class TranscriptError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const regions = ['north', 'south'];
// Validates the landed document against its blob metadata and content hash.
export function readTranscript({ bytes, metadata }, transcriptId) {
  const contentSha256 = createHash('sha256').update(bytes).digest('hex');
  if (metadata.sha256 && metadata.sha256 !== contentSha256) throw new TranscriptError('hash-mismatch', 'content hash does not match metadata');
  let doc;
  try { doc = JSON.parse(bytes.toString('utf8')); } catch { throw new TranscriptError('transcript-malformed', 'transcript is not JSON'); }
  const fields = ['transcriptId', 'region', 'product', 'agent', 'callDate', 'text'];
  if (!doc || typeof doc !== 'object' || fields.some(field => typeof doc[field] !== 'string')) throw new TranscriptError('transcript-malformed', 'transcript is missing fields');
  if (doc.transcriptId !== transcriptId) throw new TranscriptError('transcript-malformed', 'transcript id does not match the blob name');
  if (!regions.includes(doc.region) || (metadata.region && metadata.region !== doc.region)) throw new TranscriptError('transcript-malformed', 'invalid region');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(doc.callDate)) throw new TranscriptError('transcript-malformed', 'invalid call date');
  if (!doc.text.trim() || doc.text.length > 4500) throw new TranscriptError('transcript-malformed', 'text is empty or too long');
  return { ...Object.fromEntries(fields.map(field => [field, doc[field]])), contentSha256, textSha256: createHash('sha256').update(doc.text).digest('hex') };
}
