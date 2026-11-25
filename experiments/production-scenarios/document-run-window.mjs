import assert from 'node:assert/strict';

export const maximumDocumentRunMilliseconds = 120 * 60000;

// Recovery includes several real worker replacements on each target. Preserve
// the existing cleanup reserve while giving these operations a bounded window.
export function documentRunMilliseconds(env = process.env) {
  const minutes = env.PAIRED_DOCUMENT_RUN_MINUTES === undefined
    ? (env.PAIRED_PUBLICATION_RECOVERY === 'true' ? 90 : 60)
    : Number(env.PAIRED_DOCUMENT_RUN_MINUTES);
  assert.ok(Number.isInteger(minutes) && minutes >= 60 && minutes <= 120,
    'The document run window must be an integer from 60 to 120 minutes');
  return minutes * 60000;
}
