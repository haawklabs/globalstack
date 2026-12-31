import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { parseBoundedJson } from '../../core/src/json-limits.mjs';

// Azure AI Language PII detection (analyze-text) served by a local Microsoft Presidio analyzer.
export const presidioAnalyzerImage = 'mcr.microsoft.com/presidio-analyzer:2.2.360@sha256:fe81e4a3d9cae40255246c163ffaf1c12983ab6105ecac9e2c72492a5dc39bcf';

// Public built-in Azure role IDs, not credentials.
export const languageRoles = {
  cognitiveServicesUser: 'a97b65f3-24c7-4388-baec-2e87135dc908',
  languageOwner: 'f07febfe-79bc-46b1-8b37-790e26e6e498',
  languageWriter: 'f2310ca1-dc64-4889-bb49-c8e0fa3d47a8',
  languageReader: '7628b7b8-a8b2-4cdc-b46f-e9b35248918e',
};

export const languageApiVersions = new Set(['2022-05-01', '2023-04-01', '2024-11-01']);
export const languageAccountKinds = new Set(['textanalytics', 'language']);
const modelVersion = '2023-09-01';
const maxDocuments = 5;
const maxTextElements = 5120;
const maxBodyBytes = 1024 * 1024;
const scoreThreshold = 0.3;

// Presidio entity types mapped onto Azure PII categories. Unmapped Presidio types are dropped.
export const presidioCategories = {
  PERSON: 'Person',
  EMAIL_ADDRESS: 'Email',
  PHONE_NUMBER: 'PhoneNumber',
  LOCATION: 'Address',
  CREDIT_CARD: 'CreditCardNumber',
  US_SSN: 'USSocialSecurityNumber',
  IP_ADDRESS: 'IPAddress',
  URL: 'URL',
  DATE_TIME: 'DateTime',
  IBAN_CODE: 'InternationalBankingAccountNumber',
  US_BANK_NUMBER: 'USBankAccountNumber',
  US_DRIVER_LICENSE: 'USDriversLicenseNumber',
  US_PASSPORT: 'USUKPassportNumber',
  US_ITIN: 'USIndividualTaxpayerIdentification',
  UK_NHS: 'UKNationalHealthNumber',
};
const supportedCategories = new Map(Object.values(presidioCategories).map(category => [category.toLowerCase(), category]));
const presidioFor = Object.fromEntries(Object.entries(presidioCategories).map(([entity, category]) => [category, entity]));

const lower = value => String(value ?? '').toLowerCase();

function send(res, status, body) {
  if (status >= 400) res.explainError?.(body?.error);
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload),
    'apim-request-id': randomUUID(), 'x-envoy-upstream-service-time': '1' });
  res.end(payload);
}

const invalidRequest = (message, innerCode, innerMessage) => ({ error: { code: 'InvalidRequest', message,
  ...(innerCode ? { innererror: { code: innerCode, message: innerMessage } } : {}) } });
const documentError = (id, code, message) => ({ id, error: { code: 'InvalidArgument', message: 'Invalid Document in request.',
  innererror: { code, message } } });

async function readBody(req) {
  let size = 0; const chunks = [];
  for await (const chunk of req) { size += chunk.length; if (size > maxBodyBytes) return { tooLarge: true }; chunks.push(chunk); }
  try { return { body: parseBoundedJson(Buffer.concat(chunks).toString('utf8') || 'null') }; } catch { return { invalid: true }; }
}

const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });

// Presidio reports Python string indices (code points). Azure offsets depend on stringIndexType:
// TextElements_v8 (default, grapheme clusters), UnicodeCodePoint, or Utf16CodeUnit.
export function indexConverter(text, stringIndexType = 'TextElements_v8') {
  const points = [...text];
  const utf16 = [0];
  for (const point of points) utf16.push(utf16.at(-1) + point.length);
  if (stringIndexType === 'UnicodeCodePoint') return { offset: index => index, length: (start, end) => end - start };
  if (stringIndexType === 'Utf16CodeUnit') return { offset: index => utf16[index], length: (start, end) => utf16[end] - utf16[start] };
  const elementAt = new Map();
  let element = 0;
  for (const { index } of segmenter.segment(text)) elementAt.set(index, element++);
  elementAt.set(text.length, element);
  const toElement = index => { let unit = utf16[index]; while (!elementAt.has(unit)) unit--; return elementAt.get(unit); };
  return { offset: toElement, length: (start, end) => toElement(end) - toElement(start) };
}

export function textElementCount(text) {
  let count = 0;
  for (const _ of segmenter.segment(text)) count++;
  return count;
}

// Keeps the highest-scoring, then longest, of overlapping Presidio spans.
// The local named-entity model misses some self-introduced names that Azure detects, such as
// "this is Grace Fairbanks". Offsets are code points, like the analyzer's.
export function introducedNames(text) {
  const out = [], pattern = /\b(?:[Tt]his is|[Mm]y name is|I am|I'm|[Ss]peaking with|name's)\s+((?:\p{Lu}[\p{L}'-]+)(?:\s+\p{Lu}[\p{L}'-]+){1,2})/gu;
  for (const match of String(text).matchAll(pattern)) {
    const at = match.index + match[0].length - match[1].length, start = [...text.slice(0, at)].length;
    out.push({ entity_type: 'PERSON', start, end: start + [...match[1]].length, score: 0.6 });
  }
  return out;
}

export function resolveOverlaps(results) {
  const kept = [];
  for (const item of [...results].sort((a, b) => b.score - a.score || (b.end - b.start) - (a.end - a.start))) {
    if (!kept.some(other => item.start < other.end && other.start < item.end)) kept.push(item);
  }
  return kept.sort((a, b) => a.start - b.start);
}

export function redact(text, spans, character = '*') {
  const points = [...text];
  for (const { start, end } of spans) {
    const span = points.slice(start, end).join('');
    const masked = [...segmenter.segment(span)].map(() => character);
    points.splice(start, end - start, ...masked, ...Array(Math.max(0, end - start - masked.length)).fill(''));
  }
  return points.join('');
}

export function createPresidioAnalyzer(baseUrl, { fetchImpl = fetch, timeoutMs = 30000 } = {}) {
  return async ({ text, language, entities }) => {
    if (!baseUrl) throw Object.assign(new Error('No local PII engine is configured'), { status: 503 });
    let response;
    try {
      response = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/analyze`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, language, entities, score_threshold: scoreThreshold }), signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw Object.assign(new Error('The local PII engine is unavailable'), { status: 503, cause: error });
    }
    const body = await response.text();
    if (!response.ok) throw Object.assign(new Error(`The local PII engine returned ${response.status}`), { status: 503 });
    const parsed = JSON.parse(body);
    if (!Array.isArray(parsed)) throw Object.assign(new Error('The local PII engine returned an unexpected body'), { status: 503 });
    return parsed;
  };
}

// Handles /language/:analyze-text for TextAnalytics/Language accounts. `context` supplies the account's
// auth checks from the Cognitive Services router.
export function createLanguagePiiRouter({ analyzerUrl = process.env.GLOBALSTACK_LANGUAGE_PII_URL, fetchImpl = fetch, timeoutMs = 30000, analyze } = {}) {
  const engine = analyze ?? createPresidioAnalyzer(analyzerUrl, { fetchImpl, timeoutMs });

  async function piiDocuments(body, apiVersion) {
    const parameters = body.parameters ?? {};
    if (typeof parameters !== 'object' || Array.isArray(parameters)) return { status: 400, body: invalidRequest('Invalid parameters in request.') };
    const domain = parameters.domain ?? 'none';
    if (!['none', 'phi'].includes(lower(domain))) return { status: 400, body: invalidRequest('Invalid parameter in request.', 'InvalidParameterValue', `Domain '${domain}' is not supported.`) };
    const stringIndexType = parameters.stringIndexType ?? 'TextElements_v8';
    if (!['TextElements_v8', 'UnicodeCodePoint', 'Utf16CodeUnit'].includes(stringIndexType)) {
      return { status: 400, body: invalidRequest('Invalid parameter in request.', 'InvalidParameterValue', `Invalid value '${stringIndexType}' for parameter stringIndexType.`) };
    }
    let categories = null;
    if (parameters.piiCategories !== undefined) {
      if (!Array.isArray(parameters.piiCategories)) return { status: 400, body: invalidRequest('Invalid parameter in request.', 'InvalidParameterValue', 'piiCategories must be an array.') };
      const unknown = parameters.piiCategories.find(item => !supportedCategories.has(lower(item)));
      if (unknown !== undefined) {
        return { status: 400, body: invalidRequest('Invalid parameter in request.', 'InvalidParameterValue',
          `PII category '${unknown}' is not supported by the local PII engine. Supported: ${[...supportedCategories.values()].join(', ')}.`) };
      }
      categories = parameters.piiCategories.map(item => supportedCategories.get(lower(item)));
    }
    let mask = '*';
    if (parameters.redactionPolicy !== undefined) {
      const policy = parameters.redactionPolicy;
      if (apiVersion < '2024-11-01') return { status: 400, body: invalidRequest('Invalid parameter in request.', 'InvalidParameterValue', 'redactionPolicy requires api-version 2024-11-01 or later.') };
      if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
        return { status: 400, body: invalidRequest('Invalid parameter in request.', 'InvalidParameterValue', 'redactionPolicy must be an object.') };
      }
      const kind = policy.policyKind ?? 'CharacterMask';
      if (kind === 'NoMask') mask = null;
      else if (kind === 'CharacterMask') {
        mask = policy.redactionCharacter ?? '*';
        if (typeof mask !== 'string' || [...mask].length !== 1) return { status: 400, body: invalidRequest('Invalid parameter in request.', 'InvalidParameterValue', 'redactionCharacter must be a single character.') };
      } else {
        return { status: 400, body: invalidRequest('Invalid parameter in request.', 'InvalidParameterValue', `Redaction policy '${kind}' is not supported by the local PII engine.`) };
      }
    }
    const documents = body.analysisInput?.documents;
    if (!Array.isArray(documents) || !documents.length) {
      return { status: 400, body: invalidRequest('Invalid document in request.', 'MissingInputDocuments', 'Missing input documents.') };
    }
    if (documents.length > maxDocuments) {
      return { status: 400, body: invalidRequest('Invalid document in request.', 'InvalidDocumentBatch',
        `Batch request contains too many records. Max ${maxDocuments} records are permitted.`) };
    }
    const ids = documents.map(item => item?.id);
    if (ids.some(id => typeof id !== 'string' || !id)) return { status: 400, body: invalidRequest('Invalid document in request.', 'InvalidDocument', 'Document id is missing.') };
    if (new Set(ids).size !== ids.length) {
      return { status: 400, body: invalidRequest('Invalid document in request.', 'InvalidDocument', 'Request contains duplicated Ids. Make sure each document has a unique Id.') };
    }
    const entities = (categories ?? Object.values(presidioCategories)).map(category => presidioFor[category]);
    const results = [], errors = [];
    for (const document of documents) {
      const language = lower(document.language ?? 'en');
      if (typeof document.text !== 'string' || !document.text.trim()) { errors.push(documentError(document.id, 'InvalidDocument', 'Document text is empty.')); continue; }
      if (!/^en(-[a-z]+)?$/.test(language)) {
        errors.push(documentError(document.id, 'UnsupportedLanguageCode',
          `Invalid language code '${document.language}'. The local PII engine supports: en. For additional details see https://aka.ms/language-service/language-support`));
        continue;
      }
      if (textElementCount(document.text) > maxTextElements) {
        errors.push(documentError(document.id, 'InvalidDocument',
          `A document within the request was too large to be processed. Limit document size to: ${maxTextElements} text elements. For additional details on the data limitations see https://aka.ms/text-analytics-data-limits`));
        continue;
      }
      // Any engine failure aborts the whole request so unredacted text never comes back as a success.
      const found = resolveOverlaps([...(await engine({ text: document.text, language: 'en', entities })), ...introducedNames(document.text)]
        .filter(item => presidioCategories[item.entity_type] && entities.includes(item.entity_type)
          && Number.isInteger(item.start) && Number.isInteger(item.end) && item.start >= 0 && item.end > item.start));
      const points = [...document.text];
      if (found.some(item => item.end > points.length)) throw Object.assign(new Error('The local PII engine returned an out-of-range entity'), { status: 503 });
      const index = indexConverter(document.text, stringIndexType);
      results.push({
        redactedText: mask === null ? document.text : redact(document.text, found, mask),
        id: document.id,
        entities: found.map(item => ({ text: points.slice(item.start, item.end).join(''), category: presidioCategories[item.entity_type],
          offset: index.offset(item.start), length: index.length(item.start, item.end), confidenceScore: Math.round(item.score * 100) / 100 })),
        warnings: [],
      });
    }
    return { status: 200, body: { kind: 'PiiEntityRecognitionResults', results: { documents: results, errors, modelVersion } } };
  }

  return {
    async handle(req, res, account, url, context) {
      if (url.pathname !== '/language/:analyze-text') return send(res, 404, { error: { code: '404', message: 'Resource not found' } });
      if (req.method !== 'POST') return send(res, 405, { error: { code: 'MethodNotAllowed', message: 'Only POST is supported on this surface.' } });
      const apiVersion = url.searchParams.get('api-version');
      if (!languageApiVersions.has(apiVersion)) return send(res, 404, { error: { code: '404', message: 'Resource not found' } });
      if (context.publicAccessDisabled(account, req)) return send(res, 403, { error: { code: '403', message: 'Public access is disabled. Please configure private endpoint.' } });
      const resource = context.store.resources.get(lower(account.resourceId));
      if (req.headers['ocp-apim-subscription-key'] !== undefined && resource?.properties?.disableLocalAuth === true) {
        return send(res, 403, { error: { code: 'AuthenticationTypeDisabled', message: 'Key based authentication is disabled for this resource.' } });
      }
      if (!await context.authorize(req, account, Object.values(languageRoles))) {
        return send(res, 401, { error: { code: '401', message: 'Access denied due to invalid subscription key or wrong API endpoint. Make sure to provide a valid key for an active subscription and use a correct regional API endpoint for your resource.' } });
      }
      const parsed = await readBody(req);
      if (parsed.tooLarge) return send(res, 413, invalidRequest('Request Payload sent is too large to be processed. Limit request size to: 1048576', 'InvalidDocumentBatch', 'Request Payload sent is too large to be processed.'));
      if (parsed.invalid || !parsed.body || typeof parsed.body !== 'object') return send(res, 400, invalidRequest('Invalid Request.', 'InvalidRequestBodyFormat', 'Request body format is wrong. Make sure the json request is serialized correctly and there are no null members.'));
      if (parsed.body.kind !== 'PiiEntityRecognition') {
        return send(res, 400, invalidRequest('Invalid Request.', 'InvalidParameterValue', `Task kind '${parsed.body.kind}' is not supported by GlobalStack. Supported: PiiEntityRecognition.`));
      }
      try {
        const result = await piiDocuments(parsed.body, apiVersion);
        return send(res, result.status, result.body);
      } catch (error) {
        return send(res, error.status >= 500 ? error.status : 503, { error: { code: 'ServiceUnavailable', message: `${error.message}. No text was analyzed.` } });
      }
    },
  };
}

// Starts a disposable Presidio analyzer container bound to loopback and waits for it to answer.
export async function startPresidioAnalyzer({ name = `gs-presidio-${randomBytes(4).toString('hex')}`, image = presidioAnalyzerImage,
  label = 'globalstack.engine=language-pii', readyTimeoutMs = 180000 } = {}) {
  execFileSync('docker', ['run', '-d', '--rm', '--name', name, '--label', label, '--memory', '2g', '-p', '127.0.0.1::3000', image],
    { stdio: 'ignore', timeout: 120000 });
  const stop = () => { try { execFileSync('docker', ['rm', '-f', name], { stdio: 'ignore', timeout: 30000 }); } catch {} };
  try {
    const port = Number(JSON.parse(execFileSync('docker', ['inspect', name], { encoding: 'utf8' }))[0].NetworkSettings.Ports['3000/tcp'][0].HostPort);
    const url = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + readyTimeoutMs;
    for (;;) {
      try {
        const response = await fetch(`${url}/analyze`, { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: 'ready', language: 'en' }), signal: AbortSignal.timeout(5000) });
        if (response.ok) break;
      } catch {}
      if (Date.now() > deadline) throw new Error('Presidio analyzer did not become ready');
      await new Promise(done => setTimeout(done, 1000));
    }
    return { name, url, stop };
  } catch (error) { stop(); throw error; }
}
