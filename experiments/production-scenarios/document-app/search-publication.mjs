import { recordPublicationFailure } from './publication-failure-receipt.mjs';

// Observe the HTTP status on the wire as well as the one on the SDK error. Search SDK versions before
// 13.1.0 threw TypeError for an empty error body and lost the status.
export async function publishDocument({ search, blobs, config, operation, document, signal, diagnostics = false }) {
  let responseStatus;
  const options = { abortSignal: signal, ...(diagnostics ? { onResponse(response) {
    if (Number.isInteger(response.status) && response.status >= 100 && response.status <= 599) responseStatus = response.status;
  } } : {}) };
  try {
    return await (operation === 'upload' ? search.uploadDocuments([document], options)
      : search.deleteDocuments('document_id', [document.document_id], options));
  } catch (error) {
    if (diagnostics) await recordPublicationFailure({ blobs, config, document, error, responseStatus });
    throw error;
  }
}
