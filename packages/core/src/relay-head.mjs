// What Node refuses to write as a response head: a status outside 100 to 999, a header name or value with characters
// HTTP does not allow, a declared trailer on a response that is not chunked. A status below 200 is not a final answer.
const refusedHead = new Set(['ERR_HTTP_INVALID_STATUS_CODE', 'ERR_INVALID_HTTP_TOKEN', 'ERR_INVALID_CHAR', 'ERR_HTTP_INVALID_HEADER_VALUE', 'ERR_HTTP_TRAILER_INVALID']);

/**
 * Writes the status and headers a backend sent as the head of the answer to a client. False when Node refuses them;
 * nothing has been sent then, and the caller answers for the backend. A backend chooses what it sends.
 */
export function relayHead(res, status, headers) {
  if (!Number.isInteger(status) || status < 200) return false;
  try {
    res.writeHead(status, headers);
    return true;
  } catch (error) {
    if (!refusedHead.has(error?.code)) throw error;
    return false;
  }
}
