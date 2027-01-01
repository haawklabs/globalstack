import { defaultEndpoint } from './cli.mjs';

/** Text of a report line, with control characters and those that change the writing direction shown as escapes, so that no name can forge a line. */
export const printable = text => String(text).replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** The token that the commands send: the one of the variable, or the public local one. */
export const accessToken = () => process.env.GLOBALSTACK_AZURE_ACCESS_TOKEN || 'globalstack-local-token';

/**
 * Calls a local route of a running instance with a JSON value or text as `body`, and prints the warnings of the answer on `stderr`.
 * Resolves to the answer, or to null after saying on `stderr` why there is none.
 */
export async function callInstance(values, path, { method = 'GET', body, action }, stderr) {
  const url = new URL(path, defaultEndpoint(values));
  const authorization = `Bearer ${accessToken()}`;
  let response, text;
  try {
    response = await fetch(url, { method, redirect: 'error', headers: { authorization, 'content-type': 'application/json' }, body: typeof body === 'object' ? JSON.stringify(body) : body });
    text = await response.text();
  } catch (error) {
    stderr.write(`GlobalStack is not reachable at ${url.origin}: ${error.cause?.code ?? error.message}.\nStart it with "globalstack start", or pass --endpoint <url>.\n`);
    return null;
  }
  let answer = null;
  try { answer = JSON.parse(text); } catch { /* reported below */ }
  if (!response.ok || !answer) {
    stderr.write(`${action} failed: ${printable(answer?.error?.message ?? (response.ok ? 'The answer is not JSON.' : `HTTP ${response.status}`))}\n`);
    return null;
  }
  for (const warning of answer.warnings ?? []) stderr.write(`Warning: ${printable(warning)}\n`);
  return answer;
}
