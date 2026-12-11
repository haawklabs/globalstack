import { spawn } from 'node:child_process';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { azureError, classifyAzureCapture } from '../../packages/conformance/src/azure-capture-classification.mjs';

const root = new URL('../../', import.meta.url);
const armOrigin = 'https://management.azure.com';
const guidSource = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const writeMethods = new Set(['PUT', 'PATCH', 'POST']);
const knownMethods = new Set(['GET', 'DELETE', ...writeMethods]);
const apiVersionVariances = new Set(['missing-api-version', 'unsupported-api-version']);
const resourceGroupScope = /^\/subscriptions\/<subscription-id>\/resourceGroups\/([^/?]+)\/providers\/[^/?]+\/(.+?)(?:\?|$)/i;
const leftoverPlaceholder = /<[a-z][a-z0-9-]*>|\{[A-Za-z]+\}/;

export class ParityRunError extends Error {}

const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Every line and file the job emits goes through mask(). It throws when a registered value or any GUID survives,
// so a masking gap stops the run instead of reaching a log.
export function createMasker() {
  const entries = [];
  const add = (value, label) => {
    const text = String(value ?? '');
    if (text.length < 3) throw new ParityRunError(`Masking cannot be applied: ${label} is missing or too short.`);
    if (!entries.some(entry => entry.text === text)) entries.push({ text, label, pattern: new RegExp(escapeRegExp(text), 'gi') });
    entries.sort((a, b) => b.text.length - a.text.length);
  };
  const mask = value => {
    let out = String(value);
    for (const entry of entries) out = out.replace(entry.pattern, entry.label);
    out = out.replace(new RegExp(guidSource, 'gi'), '<guid>');
    const lower = out.toLowerCase();
    if (entries.some(entry => lower.includes(entry.text.toLowerCase())) || new RegExp(guidSource, 'i').test(out)) {
      throw new ParityRunError('Masking could not be applied to the output; nothing was written.');
    }
    return out;
  };
  return { add, mask };
}

export function recordedOutcome(fixture) {
  const error = azureError(fixture);
  return { status: fixture?.response?.status ?? null, code: error?.code ?? null, message: error?.message ?? null };
}

// Returns { selected: true } or { selected: false, reason } for one recorded capture.
export function selectForReplay(fixture) {
  const refuse = reason => ({ selected: false, reason });
  const method = String(fixture?.request?.method ?? '').toUpperCase();
  const status = fixture?.response?.status;
  const variance = fixture?.varianceId ?? '';
  const depth = classifyAzureCapture(fixture).depth;
  if (depth === 'capture-infrastructure-gap' || fixture?.globalstack?.validationDepth === 'capture-infrastructure-gap') {
    return refuse('classified capture-infrastructure-gap');
  }
  if (!knownMethods.has(method)) return refuse('unknown request method');
  if (!Number.isInteger(status)) return refuse('no recorded status');
  const rejected = status >= 400 && status < 500;
  if (writeMethods.has(method)) {
    if (!rejected) return refuse('write that Azure did not reject (would create or change a resource)');
    if (!/^(missing|invalid|unsupported|empty)-/.test(variance)) {
      return refuse('write whose body is not defective in itself (could be accepted in another subscription state)');
    }
    if (depth === 'subscription-or-provider-readiness' && !apiVersionVariances.has(variance)) {
      return refuse('write rejected for subscription or provider readiness, not for the request');
    }
  } else if (!rejected) {
    const body = fixture?.response?.body;
    const emptyList = method === 'GET' && status === 200 && Array.isArray(body?.value) && body.value.length === 0;
    const absentDelete = method === 'DELETE' && status === 204;
    if (!emptyList && !absentDelete) return refuse('read or delete of a resource that existed in the capture');
  }
  const scope = resourceGroupScope.exec(String(fixture?.request?.path ?? ''));
  if (!scope) return refuse('request is not scoped to a resource group');
  const nested = scope[2].split('/').length > 2;
  if (nested && status !== 404 && !apiVersionVariances.has(variance)) {
    return refuse('answer may depend on a parent resource the job does not create');
  }
  const probe = buildRequest(fixture, { subscriptionId: 'x', tenantId: 'x', resourceGroup: 'x' });
  if (leftoverPlaceholder.test(probe.path) || leftoverPlaceholder.test(JSON.stringify(probe.body ?? null))) {
    return refuse('request holds a redacted or template value that cannot be rebuilt');
  }
  return { selected: true };
}

function mapStrings(value, fn) {
  if (typeof value === 'string') return fn(value);
  if (Array.isArray(value)) return value.map(item => mapStrings(item, fn));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, nested]) => [key, mapStrings(nested, fn)]));
  return value;
}

export function buildRequest(fixture, { subscriptionId, tenantId, resourceGroup }) {
  const recordedPath = String(fixture.request.path);
  const recordedGroups = [/\/resourceGroups\/([^/?]+)/i.exec(recordedPath)?.[1], fixture.cleanup?.resourceGroupName].filter(Boolean);
  const path = recordedPath
    .replaceAll('<subscription-id>', subscriptionId)
    .replace(/(\/resourceGroups\/)[^/?]+/gi, (_, prefix) => `${prefix}${resourceGroup}`);
  // The capture tool sends MySQL flexible servers to its seed region whatever the case's region is.
  const location = fixture.resourceType === 'Microsoft.DBforMySQL/flexibleServers' ? 'westus2' : (fixture.location ?? 'eastus');
  const body = mapStrings(fixture.request.body ?? null, text => {
    let out = text;
    for (const group of recordedGroups) out = out.replaceAll(group, resourceGroup);
    return out
      .replaceAll('<subscription-id>', subscriptionId)
      .replaceAll('{subscriptionId}', subscriptionId)
      .replaceAll('<tenant-id>', tenantId)
      .replaceAll('{tenantId}', tenantId)
      .replaceAll('{resourceGroupName}', resourceGroup)
      .replaceAll('{location}', location)
      .replaceAll('{serverFarmId}', `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.Web/serverfarms/plan-parity-absent`);
  });
  return { method: String(fixture.request.method).toUpperCase(), path, body };
}

export function maskMessage(text, resourceGroups = []) {
  if (text === null || text === undefined) return null;
  let out = String(text);
  for (const group of resourceGroups.filter(Boolean)) out = out.replace(new RegExp(escapeRegExp(group), 'gi'), '<resource-group>');
  return out
    .replace(new RegExp(`${guidSource}|<subscription-id>|<tenant-id>`, 'gi'), '<id>')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, '<time>')
    .replace(/\s+/g, ' ')
    .trim();
}

export function compareOutcome(recorded, observed) {
  const sameStatusAndCode = recorded.status === observed.status && (recorded.code ?? null) === (observed.code ?? null);
  return { sameStatusAndCode, sameMessage: sameStatusAndCode && recorded.message === observed.message };
}

function observedOutcome(response, resourceGroup) {
  let body = null;
  try { body = response.text ? JSON.parse(response.text) : null; } catch { body = null; }
  const error = body?.error ?? (body?.code || body?.message ? body : null);
  const code = typeof error?.code === 'string' ? (/^[A-Za-z0-9_.-]{1,100}$/.test(error.code) ? error.code : '<unreadable>') : null;
  return { status: response.status, code, message: maskMessage(typeof error?.message === 'string' ? error.message : null, [resourceGroup]) };
}

// Interleaves capabilities so a capped run samples all of them instead of the first few alphabetically.
function roundRobin(fixtures) {
  const groups = new Map();
  for (const fixture of fixtures) groups.set(fixture.capabilityId, [...(groups.get(fixture.capabilityId) ?? []), fixture]);
  const queues = [...groups.keys()].sort().map(key => groups.get(key));
  const out = [];
  for (let index = 0; out.length < fixtures.length; index += 1) {
    for (const queue of queues) if (queue[index]) out.push(queue[index]);
  }
  return out;
}

function readConfig(env, dryRun) {
  const first = (...names) => names.map(name => env[name]?.trim()).find(Boolean) ?? null;
  const subscriptionId = first('AZURE_SUBSCRIPTION_ID', 'ARM_SUBSCRIPTION_ID');
  const tenantId = first('AZURE_TENANT_ID', 'ARM_TENANT_ID');
  const resourceGroup = first('GLOBALSTACK_AZURE_SHARED_RESOURCE_GROUP');
  if (dryRun) {
    return { subscriptionId: subscriptionId ?? '<subscription-id>', tenantId: tenantId ?? '<tenant-id>', resourceGroup: resourceGroup ?? '<resource-group>',
      known: { subscriptionId, tenantId, resourceGroup } };
  }
  if (env.GLOBALSTACK_REAL_AZURE_CONFORMANCE !== '1') throw new ParityRunError('Real Azure calls are disabled. Set GLOBALSTACK_REAL_AZURE_CONFORMANCE=1, or use --dry-run.');
  const isGuid = value => new RegExp(`^${guidSource}$`, 'i').test(value ?? '');
  if (!isGuid(subscriptionId)) throw new ParityRunError('AZURE_SUBSCRIPTION_ID must be set to a subscription ID.');
  if (!isGuid(tenantId)) throw new ParityRunError('AZURE_TENANT_ID must be set to a tenant ID.');
  if (!/^[A-Za-z0-9._()-]{3,90}$/.test(resourceGroup ?? '')) throw new ParityRunError('GLOBALSTACK_AZURE_SHARED_RESOURCE_GROUP must name an existing resource group.');
  return { subscriptionId, tenantId, resourceGroup, known: { subscriptionId, tenantId, resourceGroup } };
}

function countBy(items, keyOf) {
  const out = {};
  for (const item of items) out[keyOf(item)] = (out[keyOf(item)] ?? 0) + 1;
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

export async function runParity({
  fixtures,
  env = {},
  dryRun = false,
  limit = 200,
  capability = null,
  send,
  getToken,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  pauseMs = 1500,
  maxRetries = 2,
  log = () => {},
  now = () => new Date(),
} = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new ParityRunError('--limit must be a whole number from 1 to 1000.');
  const config = readConfig(env, dryRun);
  const masker = createMasker();
  if (config.known.subscriptionId) masker.add(config.known.subscriptionId, '<subscription-id>');
  if (config.known.tenantId) masker.add(config.known.tenantId, '<tenant-id>');
  if (config.known.resourceGroup) masker.add(config.known.resourceGroup, '<resource-group>');
  if (env.AZURE_CLIENT_ID?.trim()) masker.add(env.AZURE_CLIENT_ID.trim(), '<client-id>');
  const say = line => log(masker.mask(line));

  const inScope = fixtures.filter(fixture => !capability || fixture.capabilityId === capability)
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  if (!inScope.length) throw new ParityRunError('No recorded captures match the requested capability.');
  const skipped = [];
  const skip = (fixture, reason) => skipped.push({ id: fixture.id, capabilityId: fixture.capabilityId, reason });
  const selected = [];
  for (const fixture of inScope) {
    const decision = selectForReplay(fixture);
    if (decision.selected) selected.push(fixture); else skip(fixture, `not safe to re-send: ${decision.reason}`);
  }
  const ordered = roundRobin(selected);
  const planned = ordered.slice(0, limit);
  for (const fixture of ordered.slice(limit)) skip(fixture, 'over the limit for this run');
  const depthOf = fixture => classifyAzureCapture(fixture).depth;

  const results = [];
  const unexpectedAcceptances = [];
  let requests = 0;
  if (!dryRun) {
    if (typeof send !== 'function' || typeof getToken !== 'function') throw new ParityRunError('A sender and a token provider are required.');
    // Retries and delete probes share this ceiling, so no failure mode can multiply the request count unbounded.
    const requestCeiling = limit * 3 + 1;
    let token = null;
    let tokenAt = 0;
    const bearer = async () => {
      if (token && now().getTime() - tokenAt < 20 * 60 * 1000) return token;
      const value = String(await getToken() ?? '').trim();
      if (value.length < 20) throw new ParityRunError('The token provider returned no usable access token.');
      masker.add(value, '<token>');
      token = value;
      tokenAt = now().getTime();
      return token;
    };
    const call = async (method, path, body) => {
      const url = new URL(`${armOrigin}${path}`);
      if (!path.startsWith('/subscriptions/') || url.origin !== armOrigin) throw new ParityRunError('Refusing a request outside the management endpoint.');
      for (let attempt = 0; ; attempt += 1) {
        if (requests >= requestCeiling) return null;
        if (requests > 0) await sleep(pauseMs);
        requests += 1;
        const response = await send({
          method,
          url: url.href,
          headers: { authorization: `Bearer ${await bearer()}`, 'content-type': 'application/json' },
          body: body === null || body === undefined ? undefined : JSON.stringify(body),
        });
        if (response.status === 401) throw new ParityRunError('Azure refused the access token (HTTP 401).');
        if ((response.status !== 429 && response.status < 500) || attempt >= maxRetries) return response;
        const after = Number(response.headers?.['retry-after']);
        await sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 60) * 1000 : 5000 * 2 ** attempt);
      }
    };

    const group = await call('GET', `/subscriptions/${config.subscriptionId}/resourcegroups/${config.resourceGroup}?api-version=2021-04-01`, null);
    if (group?.status !== 200) throw new ParityRunError(`The resource group could not be read (HTTP ${group?.status ?? 'none'}); no request was re-sent.`);

    let writesHalted = false;
    for (const fixture of planned) {
      const request = buildRequest(fixture, config);
      const isWrite = writeMethods.has(request.method);
      if (isWrite && writesHalted) { skip(fixture, 'writes halted after Azure accepted a request it used to reject'); continue; }
      let response;
      try {
        if (request.method === 'DELETE') {
          const exists = await call('GET', request.path, null);
          if (!exists) { skip(fixture, 'request ceiling reached'); continue; }
          if (exists.status >= 200 && exists.status < 300) { skip(fixture, 'delete target exists in the resource group; delete not sent'); continue; }
        }
        response = await call(request.method, request.path, request.body);
      } catch (error) {
        if (error instanceof ParityRunError) throw error;
        skip(fixture, `request failed before an answer (${/^[A-Za-z_]{1,40}$/.test(error?.cause?.code ?? error?.name ?? '') ? (error.cause?.code ?? error.name) : 'error'})`);
        continue;
      }
      if (!response) { skip(fixture, 'request ceiling reached'); continue; }
      if (response.status === 429 || response.status >= 500) { skip(fixture, `no stable answer after retries (HTTP ${response.status})`); continue; }
      const recorded = recordedOutcome(fixture);
      if (response.status === 403 && recorded.status !== 403) { skip(fixture, 'the job identity is not authorized for this request'); continue; }
      const recordedGroup = /\/resourceGroups\/([^/?]+)/i.exec(fixture.request.path)?.[1];
      recorded.message = maskMessage(recorded.message, [recordedGroup]);
      const observed = observedOutcome(response, config.resourceGroup);
      const result = { id: fixture.id, capabilityId: fixture.capabilityId, method: request.method,
        recorded: { status: recorded.status, code: recorded.code }, observed: { status: observed.status, code: observed.code },
        ...compareOutcome(recorded, observed) };
      results.push(result);
      if (isWrite && response.status >= 200 && response.status < 300) {
        writesHalted = true;
        const removal = await call('DELETE', request.path, null);
        let gone = removal?.status === 404;
        for (let attempt = 0; !gone && attempt < 6; attempt += 1) {
          await sleep(10000);
          gone = (await call('GET', request.path, null))?.status === 404;
        }
        unexpectedAcceptances.push({ id: fixture.id, capabilityId: fixture.capabilityId, deleteStatus: removal?.status ?? null, verifiedDeleted: gone });
        say(`Azure accepted ${fixture.id}, which it used to reject. Deleted: ${gone ? 'verified' : 'NOT VERIFIED'}. No further writes are sent.`);
      }
    }
  }

  const capabilityIds = [...new Set(inScope.map(fixture => fixture.capabilityId))].sort();
  const tally = (items, skips) => ({
    sent: items.length,
    sameStatusAndCode: items.filter(item => item.sameStatusAndCode).length,
    sameMessage: items.filter(item => item.sameMessage).length,
    changed: items.filter(item => !item.sameStatusAndCode).length,
    skipped: skips.length,
  });
  const report = {
    generatedAt: now().toISOString(),
    mode: dryRun ? 'dry-run' : 'azure',
    capabilityFilter: capability,
    limit,
    capturesInScope: inScope.length,
    selected: selected.length,
    selectedByDepth: countBy(selected, depthOf),
    planned: planned.length,
    plannedByDepth: countBy(planned, depthOf),
    requestsMade: requests,
    total: tally(results, skipped),
    capabilities: Object.fromEntries(capabilityIds.map(id => [id, tally(results.filter(item => item.capabilityId === id), skipped.filter(item => item.capabilityId === id))])),
    changed: results.filter(item => !item.sameStatusAndCode).map(({ id, capabilityId, recorded, observed }) => ({ id, capabilityId, recorded, observed })),
    messageChanged: results.filter(item => item.sameStatusAndCode && !item.sameMessage).map(item => item.id),
    unexpectedAcceptances,
    skippedReasons: countBy(skipped, item => item.reason),
    skipped,
    ...(dryRun ? { wouldSend: planned.map(fixture => { const request = buildRequest(fixture, config); return { id: fixture.id, method: request.method, path: request.path }; }) } : {}),
    limitation: 'Covers only requests Azure rejects and reads or deletes of absent names. It says nothing about success paths, and a matching answer in one subscription and region is not proof for others.',
  };
  const maskedReport = JSON.parse(masker.mask(JSON.stringify(report)));
  const markdown = masker.mask(renderMarkdown(report));
  return { report: maskedReport, markdown, cleanupUnverified: unexpectedAcceptances.some(item => !item.verifiedDeleted) };
}

function renderMarkdown(report) {
  const row = (name, t) => `| ${name} | ${t.sent} | ${t.sameStatusAndCode} | ${t.sameMessage} | ${t.changed} | ${t.skipped} |`;
  const outcome = side => `${side.status} ${side.code ?? 'no code'}`;
  const lines = [
    '# Azure parity',
    '',
    `Mode: ${report.mode}. Captures in scope: ${report.capturesInScope}. Safe to re-send: ${report.selected}. Planned: ${report.planned} (limit ${report.limit}). Requests made: ${report.requestsMade}.`,
    '',
    '| Capability | Sent | Same status and code | Same message | Changed | Skipped |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
    ...Object.entries(report.capabilities).map(([id, t]) => row(id, t)),
    row('**Total**', report.total),
    '',
    '## Changed',
    '',
    ...(report.changed.length
      ? report.changed.map(item => `- \`${item.id}\`: recorded ${outcome(item.recorded)}, now ${outcome(item.observed)}`)
      : [report.mode === 'dry-run' ? 'Nothing was sent.' : 'No re-sent request changed status or error code.']),
    '',
    ...(report.unexpectedAcceptances.length ? ['## Accepted writes (review now)', '',
      ...report.unexpectedAcceptances.map(item => `- \`${item.id}\`: Azure accepted a request it used to reject. Delete status ${item.deleteStatus ?? 'none'}, deletion ${item.verifiedDeleted ? 'verified' : 'NOT VERIFIED'}.`), ''] : []),
    '## Skipped',
    '',
    ...(Object.keys(report.skippedReasons).length ? Object.entries(report.skippedReasons).map(([reason, count]) => `- ${count}: ${reason}`) : ['Nothing was skipped.']),
    '',
    ...(report.wouldSend ? ['## Would send', '', ...report.wouldSend.map(item => `- \`${item.id}\`: ${item.method} \`${item.path}\``), ''] : []),
    report.limitation,
    '',
  ];
  return lines.join('\n');
}

export async function loadFixtures(directory = new URL('fixtures/azure-captures/', root)) {
  const names = (await readdir(directory)).filter(name => name.endsWith('.json')).sort();
  return Promise.all(names.map(async name => JSON.parse(await readFile(new URL(name, directory), 'utf8'))));
}

function azAccessToken() {
  return new Promise((resolve, reject) => {
    const child = spawn('az', ['account', 'get-access-token', '--resource', 'https://management.azure.com/', '--query', 'accessToken', '--output', 'tsv'],
      { stdio: ['ignore', 'pipe', 'ignore'] });
    let stdout = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.on('error', () => reject(new ParityRunError('The Azure CLI could not be started to get an access token.')));
    child.on('close', code => (code === 0 && stdout.trim()
      ? resolve(stdout.trim())
      : reject(new ParityRunError(`The Azure CLI returned no access token (exit code ${code}).`))));
  });
}

async function fetchSender({ method, url, headers, body }) {
  // Redirects are not followed, so the bearer token only ever goes to the management endpoint.
  const response = await fetch(url, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(60000) });
  return { status: response.status, headers: { 'retry-after': response.headers.get('retry-after') }, text: await response.text() };
}

async function main(argv) {
  const args = new Map(argv.map(arg => {
    const [key, ...rest] = arg.replace(/^--/, '').split('=');
    return [key, rest.length ? rest.join('=') : 'true'];
  }));
  for (const key of args.keys()) if (!['dry-run', 'limit', 'capability'].includes(key)) throw new ParityRunError(`Unknown option --${key}.`);
  const { report, markdown, cleanupUnverified } = await runParity({
    fixtures: await loadFixtures(),
    env: process.env,
    dryRun: args.get('dry-run') === 'true',
    limit: Number(args.get('limit') ?? 200),
    capability: args.get('capability') ?? null,
    send: fetchSender,
    getToken: azAccessToken,
    log: line => console.log(line),
  });
  const output = new URL('dist/azure-parity/', root);
  await mkdir(output, { recursive: true });
  await writeFile(new URL('report.json', output), `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(new URL('report.md', output), markdown);
  console.log(markdown);
  if (cleanupUnverified) process.exitCode = 3;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    // Only this script's own fixed messages are printed; anything else could carry an identifier.
    console.error(`Azure parity could not run: ${error instanceof ParityRunError ? error.message : 'unexpected error; no detail is printed so identifiers stay out of the log.'}`);
    process.exitCode = 2;
  }
}
