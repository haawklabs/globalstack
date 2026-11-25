import { recordPublicationFailure } from './publication-failure-receipt.mjs';

// Observe the SDK's actual HTTP status before error deserialization. Some empty
// service error bodies throw TypeError and lose the RestError status entirely.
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
