import { validateHeaderName, validateHeaderValue } from 'node:http';

/**
 * Writes the status and headers a backend sent as the head of the answer to a client. False, with the response
 * untouched, when they cannot be relayed: a status that is not a final one Node can write, or a header name or value
 * Node refuses. A backend chooses what it sends, so the caller answers for it. A declared trailer is dropped: no
 * trailers are relayed, and Node refuses the declaration on a response that is not chunked.
 */
export function relayHead(res, status, headers) {
  if (!Number.isInteger(status) || status < 200 || status > 999) return false;
  const relayed = {};
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === 'trailer') continue;
    try {
      validateHeaderName(name);
      for (const each of Array.isArray(value) ? value : [value]) validateHeaderValue(name, each);
    } catch { return false; }
    relayed[name] = value;
  }
  res.writeHead(status, relayed);
  return true;
}
