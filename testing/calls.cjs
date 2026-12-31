// Assertions on the calls between resources that a running GlobalStack recorded, for any test framework.
// CommonJS, so that test files of both module kinds can load it.
const { AssertionError } = require('node:assert');

const pollMs = 50;
const fail = message => { throw new AssertionError({ message }); };
const show = filter => JSON.stringify(filter);
const line = call => `  ${call.time} ${call.source} -> ${call.target} ${call.operation} ${call.path} ${call.status ?? 'in progress'}`;

/** The answer of /_globalstack/calls: `{ time, value, gaps }`. The filters are source, target, operation, since and until. */
async function recordedCalls(filter = {}, {
  endpoint = process.env.GLOBALSTACK_ENDPOINT ?? 'http://127.0.0.1:4770',
  accessToken = process.env.GLOBALSTACK_AZURE_ACCESS_TOKEN ?? 'globalstack-local-token',
} = {}) {
  const url = new URL('/_globalstack/calls', endpoint);
  for (const [name, value] of Object.entries(filter)) {
    if (value === undefined || value === null) throw new TypeError(`The filter '${name}' has no value.`);
    url.searchParams.set(name, typeof value.toISOString === 'function' ? value.toISOString() : value);
  }
  let response;
  try { response = await fetch(url, { headers: { authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(10_000) }); }
  catch (error) {
    throw new Error(`GlobalStack does not answer at ${endpoint} (${error.cause?.code ?? error.message}). Start it, or name its address in GLOBALSTACK_ENDPOINT or the option endpoint.`, { cause: error });
  }
  const text = await response.text();
  if (!response.ok) throw new Error(`GlobalStack answered ${response.status}: ${text}`);
  return JSON.parse(text);
}

async function waitFor(filters, { timeoutMs = 2000, ...options } = {}) {
  if (!filters.length) throw new TypeError('Give at least one filter.');
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = [];
    let answer;
    for (const filter of filters) {
      answer = await recordedCalls(filter, options);
      const next = answer.value.find(call => call.status !== null && call.seq > (found.at(-1)?.seq ?? 0));
      if (!next) break;
      found.push(next);
    }
    if (found.length === filters.length) return { found, answer };
    if (Date.now() >= deadline) {
      fail([`No finished call matches ${show(filters[found.length])}${found.length ? ' after:' : '.'}`, ...found.map(line),
        ...(answer.value.length ? ['Calls that match the filter alone:', ...answer.value.map(line)] : []), ...answer.gaps].join('\n'));
    }
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
}

/** Waits until a finished call matches the filter. Returns every finished call that matches. */
async function assertCalled(filter, options) {
  return (await waitFor([filter], options)).answer.value.filter(call => call.status !== null);
}

/** Waits until each filter has a finished call that began after the call of the filter before it. Returns those calls. */
async function assertCalledInOrder(filters, options) {
  return (await waitFor(filters, options)).found;
}

/** Fails when a call since `since` matches the filter, also one in progress, and when the record can lack such a call. */
async function assertNotCalled(filter, options) {
  if (!filter.since) throw new TypeError("Give 'since', the time from which no call may have begun.");
  const { value, gaps } = await recordedCalls(filter, options);
  if (value.length) fail([`Expected no call that matches ${show(filter)}, found ${value.length}:`, ...value.map(line)].join('\n'));
  if (gaps.length) fail([`Cannot tell that no call matches ${show(filter)}:`, ...gaps].join('\n'));
}

module.exports = { recordedCalls, assertCalled, assertCalledInOrder, assertNotCalled };
