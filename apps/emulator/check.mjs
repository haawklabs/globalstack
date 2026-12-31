import { severities } from '../../packages/core/src/security-rules.mjs';

// Build systems act on command markers in a log, and whoever deploys chooses the names printed here.
const unmarked = text => text.replace(/##/g, '#\\u0023');
const plain = text => unmarked(String(text)).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** Prints the security findings of a running instance. Resolves to 1 when one reaches the chosen severity, and to 2 when the check could not run. */
export async function check(endpoint, { 'fail-on': failOn = 'high', json }, { stdout, stderr }) {
  let response, body;
  try {
    response = await fetch(new URL('/_globalstack/check', endpoint), { headers: { authorization: 'Bearer globalstack-local-token' }, redirect: 'error' });
    body = await response.json();
  } catch (error) {
    stderr.write(`GlobalStack is not reachable at ${endpoint.origin}: ${error.cause?.code ?? error.message}.\nStart it with "globalstack start", or pass --endpoint <url>.\n`);
    return 2;
  }
  if (!response.ok || !Array.isArray(body.findings)) {
    stderr.write(`Check failed: ${plain(body.error?.message ?? `HTTP ${response.status}`)}\n`);
    return 2;
  }
  const { findings } = body;
  if (json) stdout.write(`${unmarked(JSON.stringify(body, null, 2))}\n`);
  else {
    for (const { ruleId, severity, resourceId, property, fix } of findings) stdout.write(`${severity.toUpperCase().padEnd(6)}  ${ruleId}\n        ${plain(resourceId)}\n        ${plain(property)}\n        Fix: ${fix}\n`);
    stdout.write(`${[...severities].reverse().map(severity => `${findings.filter(finding => finding.severity === severity).length} ${severity}`).join(', ')}.\n`);
  }
  return findings.some(({ severity }) => severities.indexOf(severity) >= severities.indexOf(failOn)) ? 1 : 0;
}
