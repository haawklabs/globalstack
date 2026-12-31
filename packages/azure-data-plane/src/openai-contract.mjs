import { countChatPromptTokens, countTokens } from './openai-tokens.mjs';

// The Azure OpenAI data-plane contract that holds whichever backend answers: api-version matrix,
// request validation, content-filter result blocks and deployment rate limits.

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const typeName = value => value === null ? 'null' : Array.isArray(value) ? 'an array' : typeof value === 'object' ? 'an object'
  : typeof value === 'number' ? (Number.isInteger(value) ? 'an integer' : 'a decimal') : typeof value === 'boolean' ? 'a boolean' : 'a string';

/** An OpenAI-shaped invalid request error as { status, body }. */
export const invalidRequest = (message, param = null, code = null, status = 400) =>
  ({ status, body: { error: { message, type: 'invalid_request_error', param, code } } });

const resourceNotFound = { status: 404, body: { error: { code: '404', message: 'Resource not found' } } };

// Data-plane api-versions Azure documents for the deployment-scoped inference routes.
const inferenceGa = ['2023-05-15', '2024-02-01', '2024-06-01', '2024-10-21'];
const inferencePreview = ['2023-03-15-preview', '2023-06-01-preview', '2023-07-01-preview', '2023-08-01-preview', '2023-09-01-preview',
  '2023-10-01-preview', '2023-12-01-preview', '2024-02-15-preview', '2024-03-01-preview', '2024-04-01-preview', '2024-05-01-preview',
  '2024-07-01-preview', '2024-08-01-preview', '2024-09-01-preview', '2024-10-01-preview', '2024-12-01-preview', '2025-01-01-preview',
  '2025-02-01-preview', '2025-03-01-preview', '2025-04-01-preview'];
export const apiVersions = {
  'chat/completions': new Set([...inferenceGa, ...inferencePreview]),
  embeddings: new Set(['2022-12-01', ...inferenceGa, ...inferencePreview]),
  responses: new Set(['2025-03-01-preview', '2025-04-01-preview', 'preview']),
  v1: new Set(['preview', 'latest']),
};

/** Returns the Azure error for an api-version the route does not accept, or null. `extra` lists versions to accept as well. */
export function apiVersionProblem(route, version, extra = []) {
  const allowed = name => apiVersions[name].has(version) || extra.includes(version);
  if (route.v1) {
    if (version === null || allowed('v1')) return null;
    return { status: 400, body: { error: { code: 'BadRequest', message: 'API version not supported' } } };
  }
  if (route.operation === 'responses') {
    if (allowed('responses')) return null;
    if (/^\d{4}-\d{2}-\d{2}(-preview)?$/.test(version ?? '')) {
      return { status: 400, body: { error: { code: 'BadRequest', message: 'Azure OpenAI Responses API is enabled only for api-version 2025-03-01-preview and later' } } };
    }
    return resourceNotFound;
  }
  return allowed(route.operation) ? null : resourceNotFound;
}

const chatParameters = new Set(['messages', 'model', 'frequency_penalty', 'logit_bias', 'logprobs', 'top_logprobs', 'max_tokens', 'max_completion_tokens',
  'n', 'presence_penalty', 'response_format', 'seed', 'stop', 'stream', 'stream_options', 'temperature', 'top_p', 'tools', 'tool_choice',
  'parallel_tool_calls', 'user', 'function_call', 'functions', 'data_sources', 'store', 'metadata', 'reasoning_effort', 'modalities', 'prediction',
  'audio', 'service_tier', 'user_security_context', 'web_search_options', 'verbosity', 'prompt_cache_key', 'safety_identifier']);

// Parameters a local model cannot apply, with the value that has no effect (null when there is none).
// The other unused chat parameters (user, store, metadata, service_tier and so on) do not change the answer.
const localChatDefaults = { logit_bias: {}, functions: null, function_call: 'none', reasoning_effort: null, modalities: ['text'], prediction: null,
  audio: null, data_sources: null, web_search_options: null, verbosity: 'medium' };
/** What an answer written in a script cannot give. Every other setting leaves the script's answer as it is. */
const scriptChatDefaults = { n: 1, logprobs: false };
export const scriptResponsesDefaults = { background: false, include: [], top_logprobs: 0 };
// A null inside `reasoning` means the default. Elsewhere, such as in logit_bias, it is a value of its own. JSON.stringify would
// write a number too large for JavaScript as null.
const sameValue = (name, value, other) => JSON.stringify(value, (key, item) => item === null && name === 'reasoning' ? undefined
  : item === Infinity || item === -Infinity ? String(item) : item) === JSON.stringify(other);

/** The error for a request the local model server cannot serve as asked. */
export const localModelLimit = (message, param) => invalidRequest(message, param, 'GlobalStackLocalModelLimit');

/** Refuses the first parameter that has a value other than null or its default in `defaults`, else returns null. */
export function localParameterProblem(body, defaults = localChatDefaults, source = 'The local model') {
  const name = Object.keys(defaults).find(key => body[key] !== undefined && body[key] !== null && !sameValue(key, body[key], defaults[key]));
  return name ? localModelLimit(`${source} cannot apply the given value of '${name}'. Leave it out, or use proxy mode.`, name) : null;
}

/** The error for a valid chat request that the local model, or a script in its place, cannot serve as asked, else null. */
export function localChatProblem(body, scripted) {
  if (scripted) return localParameterProblem(body, scriptChatDefaults, 'A scripted answer');
  const choice = body.tool_choice;
  return choice !== null && typeof choice === 'object' && !['function', 'custom'].includes(choice.type)
    ? localModelLimit("The local model cannot apply the given value of 'tool_choice'. Leave it out, or use proxy mode.", 'tool_choice') : localParameterProblem(body);
}

// A JSON value such as {"toString": null} cannot be turned into a string.
export const shown = value => { try { return `${value}`; } catch { return JSON.stringify(value); } };
const isToolCall = call => { const { name } = (call?.type === 'custom' ? call.custom : call?.function) ?? {}; return typeof name === 'string' && name !== ''; };

/** Chat sends the arguments of a call as text. The Responses API also takes the objects that some model servers return. */
export const hasTextPayload = call => typeof (call.type === 'custom' ? call.custom.input : call.function.arguments) === 'string';

/** The first choice of a model server's answer. Anything but a message of text and tool calls is an error. */
export function localChoice(answer) {
  const choice = Array.isArray(answer?.choices) ? answer.choices[0] : undefined, message = choice?.message;
  if (message === null || typeof message !== 'object' || Array.isArray(message)) throw Object.assign(new Error('The local model server returned no answer'), { status: 502 });
  if ([message.content, message.refusal].some(part => part != null && typeof part !== 'string') || message.tool_calls != null && !(Array.isArray(message.tool_calls) && message.tool_calls.every(isToolCall))) {
    throw Object.assign(new Error('The local model server returned an answer that is neither text nor tool calls'), { status: 502 });
  }
  return choice;
}

const roles = ['system', 'assistant', 'user', 'function', 'tool', 'developer'];

function rangeProblem(body, name, { min, max, integer = false }) {
  const value = body[name];
  if (value === undefined || value === null) return null;
  const kind = integer ? 'integer' : 'decimal';
  if (typeof value !== 'number' || !Number.isFinite(value) || integer && !Number.isInteger(value)) {
    return invalidRequest(`Invalid type for '${name}': expected ${integer ? 'an integer' : 'a decimal'}, but got ${typeName(value)} instead.`, name, 'invalid_type');
  }
  if (min !== undefined && value < min) return invalidRequest(`Invalid '${name}': ${kind} below minimum value. Expected a value >= ${min}, but got ${value} instead.`, name, `${kind}_below_min_value`);
  if (max !== undefined && value > max) return invalidRequest(`Invalid '${name}': ${kind} above maximum value. Expected a value <= ${max}, but got ${value} instead.`, name, `${kind}_above_max_value`);
  return null;
}

export function booleanProblem(body, name) {
  const value = body[name];
  if (value === undefined || value === null || typeof value === 'boolean') return null;
  return invalidRequest(`Invalid type for '${name}': expected a boolean, but got ${typeName(value)} instead.`, name, 'invalid_type');
}

/** Validates a chat completions body; returns { error } or { tokens } (of the prompt). */
export function validateChat(body, model) {
  if (!isObject(body)) return { error: invalidRequest("Invalid type for 'messages': expected an array, but got null instead.", 'messages', 'invalid_type') };
  const unknown = Object.keys(body).find(key => !chatParameters.has(key));
  if (unknown !== undefined) return { error: invalidRequest(`Unrecognized request argument supplied: ${unknown}`) };
  if (body.messages === undefined) return { error: invalidRequest("Missing required parameter: 'messages'.", 'messages', 'missing_required_parameter') };
  if (!Array.isArray(body.messages)) return { error: invalidRequest(`Invalid type for 'messages': expected an array, but got ${typeName(body.messages)} instead.`, 'messages', 'invalid_type') };
  if (!body.messages.length) return { error: invalidRequest("Invalid 'messages': empty array. Expected an array with minimum length 1, but got an empty array instead.", 'messages', 'empty_array') };
  for (const [index, message] of body.messages.entries()) {
    const at = `messages[${index}]`;
    if (!isObject(message)) return { error: invalidRequest(`Invalid type for '${at}': expected an object, but got ${typeName(message)} instead.`, at, 'invalid_type') };
    if (message.role === undefined) return { error: invalidRequest(`Missing required parameter: '${at}.role'.`, `${at}.role`, 'missing_required_parameter') };
    if (!roles.includes(message.role)) {
      return { error: invalidRequest(`Invalid value: '${shown(message.role)}'. Supported values are: 'system', 'assistant', 'user', 'function', 'tool', and 'developer'.`, `${at}.role`, 'invalid_value') };
    }
  }
  for (const [name, limits] of [['temperature', { min: 0, max: 2 }], ['top_p', { min: 0, max: 1 }], ['presence_penalty', { min: -2, max: 2 }],
    ['frequency_penalty', { min: -2, max: 2 }], ['n', { min: 1, max: 128, integer: true }], ['max_tokens', { min: 1, integer: true }],
    ['max_completion_tokens', { min: 1, integer: true }], ['top_logprobs', { min: 0, max: 20, integer: true }], ['seed', { min: Number.MIN_SAFE_INTEGER, max: Number.MAX_SAFE_INTEGER, integer: true }]]) {
    const problem = rangeProblem(body, name, limits);
    if (problem) return { error: problem };
  }
  for (const name of ['stream', 'logprobs', 'parallel_tool_calls']) {
    const problem = booleanProblem(body, name);
    if (problem) return { error: problem };
  }
  if (body.top_logprobs != null && body.logprobs !== true) return { error: invalidRequest("The 'top_logprobs' parameter is only allowed when 'logprobs' is enabled.", 'top_logprobs') };
  const kind = ['function', 'custom'].find(type => type === body.tool_choice?.type), chosen = kind && body.tool_choice[kind]?.name;
  if (kind && !(typeof chosen === 'string' && chosen && Array.isArray(body.tools) && body.tools.some(tool => tool?.type === kind && tool[kind]?.name === chosen))) {
    return { error: invalidRequest(`Tool choice '${kind}' not found in 'tools' parameter.`, 'tool_choice') };
  }
  if (body.stream_options != null && body.stream !== true) return { error: invalidRequest("The 'stream_options' parameter is only allowed when 'stream' is enabled.", 'stream_options') };
  const limitName = body.max_completion_tokens != null ? 'max_completion_tokens' : 'max_tokens';
  const maxTokens = body[limitName] ?? undefined;
  if (maxTokens !== undefined && model.maxOutputTokens && maxTokens > model.maxOutputTokens) {
    return { error: invalidRequest(`${limitName} is too large: ${maxTokens}. This model supports at most ${model.maxOutputTokens} completion tokens, whereas you provided ${maxTokens}.`, limitName, 'invalid_value') };
  }
  const promptTokens = countChatPromptTokens(body.messages, { encoding: model.encoding, tools: body.tools });
  const context = chatContextProblem(model, promptTokens, maxTokens);
  return context ? { error: context } : { tokens: promptTokens };
}

/** The context_length_exceeded error when a prompt plus completion budget overflows the model's window, else null. */
export function chatContextProblem(model, promptTokens, maxTokens) {
  const window = model.contextWindow;
  if (!window || promptTokens + (maxTokens ?? 0) <= window) return null;
  const message = maxTokens === undefined
    ? `This model's maximum context length is ${window} tokens. However, your messages resulted in ${promptTokens} tokens. Please reduce the length of the messages.`
    : `This model's maximum context length is ${window} tokens. However, you requested ${promptTokens + maxTokens} tokens (${promptTokens} in the messages, ${maxTokens} in the completion). Please reduce the length of the messages or completion.`;
  return invalidRequest(message, 'messages', 'context_length_exceeded');
}

/** The Responses API overflow error, else null. */
export function responsesContextProblem(model, inputTokens) {
  if (!model.contextWindow || inputTokens <= model.contextWindow) return null;
  return invalidRequest('Your input exceeds the context window of this model. Please adjust your input and try again.', 'input', 'context_length_exceeded');
}

/** Validates an embeddings body; returns { error } or { inputs, tokens }. */
export function validateEmbeddings(body, model) {
  const inputs = typeof body?.input === 'string' ? [body.input] : body?.input;
  if (!Array.isArray(inputs) || !inputs.length || inputs.some(item => typeof item !== 'string' || !item)) {
    return { error: invalidRequest("'input' must be a non-empty string or array of non-empty strings.", 'input') };
  }
  if (inputs.length > 2048) return { error: invalidRequest(`Invalid 'input': array too long. Expected an array with maximum length 2048, but got an array with length ${inputs.length} instead.`, 'input', 'array_above_max_length') };
  const format = body.encoding_format;
  if (format !== undefined && format !== 'float' && format !== 'base64') {
    return { error: invalidRequest(`Invalid value: '${shown(format)}'. Supported values are: 'float' and 'base64'.`, 'encoding_format', 'invalid_value') };
  }
  const dimensions = body.dimensions;
  if (dimensions !== undefined && (!Number.isSafeInteger(dimensions) || dimensions < 1 || dimensions > model.azureMaxDimensions)) {
    return { error: invalidRequest(`Invalid value for 'dimensions' = ${dimensions}. Must be less than or equal to ${model.azureMaxDimensions}.`) };
  }
  const counts = inputs.map(text => countTokens(text, model.encoding));
  const largest = Math.max(...counts);
  if (model.maxInputTokens && largest > model.maxInputTokens) {
    return { error: invalidRequest(`This model's maximum context length is ${model.maxInputTokens} tokens, however you requested ${largest} tokens (${largest} in your prompt; 0 for the completion). Please reduce your prompt; or completion length.`) };
  }
  return { inputs, tokens: counts.reduce((sum, count) => sum + count, 0) };
}

// Content filtering. Severity thresholds follow Microsoft.DefaultV2 (block medium and high) unless the
// deployment names a custom RAI policy with contentFilters.
const severities = ['safe', 'low', 'medium', 'high'];
const categoryKeys = { Hate: 'hate', SelfHarm: 'self_harm', Sexual: 'sexual', Violence: 'violence' };
const policyNames = { hate: 'hate', selfharm: 'self_harm', self_harm: 'self_harm', sexual: 'sexual', violence: 'violence' };

/** Reads blocking thresholds per category and source from an RAI policy resource. */
export function filterPolicy(raiPolicy) {
  const policy = { prompt: {}, completion: {} };
  for (const key of Object.values(categoryKeys)) { policy.prompt[key] = 'medium'; policy.completion[key] = 'medium'; }
  for (const filter of raiPolicy?.properties?.contentFilters ?? []) {
    const key = policyNames[String(filter?.name ?? '').toLowerCase()];
    const source = String(filter?.source ?? '').toLowerCase();
    if (!key || !policy[source]) continue;
    policy[source][key] = filter.enabled === false || filter.blocking === false ? null : String(filter.severityThreshold ?? 'medium').toLowerCase();
  }
  return policy;
}

/** Builds a content_filter_results block from category severities. */
export function filterResults(severityByCategory, { prompt, policy = filterPolicy() }) {
  const thresholds = policy[prompt ? 'prompt' : 'completion'];
  const results = {};
  for (const key of ['hate', 'self_harm', 'sexual', 'violence']) {
    const severity = severityByCategory[key] ?? 'safe';
    const threshold = thresholds[key];
    results[key] = { filtered: Boolean(threshold) && severity !== 'safe' && severities.indexOf(severity) >= severities.indexOf(threshold), severity };
  }
  Object.assign(results, prompt ? { jailbreak: { filtered: false, detected: false } }
    : { protected_material_code: { filtered: false, detected: false }, protected_material_text: { filtered: false, detected: false } });
  return results;
}

/** Severity per result key from the categories a classifier flagged. */
export function severitiesFor(categories, severity = 'medium') {
  return Object.fromEntries(Object.entries(categoryKeys).map(([category, key]) => [key, categories.includes(category) ? severity : 'safe']));
}

export const isFiltered = results => Object.values(results).some(entry => entry?.filtered === true);

/** The 400 Azure returns when the prompt is blocked. */
export function promptFilteredError(results) {
  return { status: 400, body: { error: {
    message: "The response was filtered due to the prompt triggering Azure OpenAI's content management policy. Please modify your prompt and retry. To learn more about our content filtering policies please read our documentation: https://go.microsoft.com/fwlink/?linkid=2198766",
    type: null, param: 'prompt', code: 'content_filter', status: 400,
    innererror: { code: 'ResponsibleAIPolicyViolation', content_filter_result: results },
  } } };
}

// Deployment rate limits. Standard and GlobalStandard capacity is in units of 1,000 TPM, with 6 RPM per unit.
// Tokens count when they are used, not when they are asked for: the prompt on admission and the generated tokens with the answer.
export class DeploymentRateLimiter {
  constructor({ now = () => Date.now(), windowMs = 60000 } = {}) { this.now = now; this.windowMs = windowMs; this.usage = new Map(); }

  limits(capacity) { return { requests: capacity * 6, tokens: capacity * 1000 }; }

  /**
   * Admits or refuses one request; returns { ok, count }, or { ok, retryAfter, reason, headers } when refused. `count(generated, prompt)` adds generated
   * tokens at the time of the call, corrects the prompt tokens when `prompt` is given, and returns the headers as they are then.
   * Without a capacity there is no limit and no `count`.
   */
  take(key, capacity, promptTokens) {
    if (!capacity) return { ok: true };
    const now = this.now(), limit = this.limits(capacity), usage = this.usage.get(key) ?? { requests: new UsageWindow(this.windowMs), tokens: new UsageWindow(this.windowMs) };
    this.usage.set(key, usage);
    for (const window of Object.values(usage)) window.expire(now);
    const overRequests = usage.requests.total >= limit.requests, overTokens = usage.tokens.total >= limit.tokens;
    if (!overRequests && !overTokens) {
      usage.requests.add(now, 1);
      const prompt = usage.tokens.add(now, promptTokens);
      const count = (generated, actualPrompt) => {
        if (actualPrompt !== undefined) usage.tokens.correct(prompt, actualPrompt);
        if (generated) usage.tokens.add(this.now(), generated);
        return this.headers(usage, limit);
      };
      return { ok: true, count };
    }
    const wait = Math.max(usage.requests.waitBelow(limit.requests, now), usage.tokens.waitBelow(limit.tokens, now));
    const retryAfter = Math.ceil(wait / 1000);
    return { ok: false, retryAfter, reason: overRequests ? 'call' : 'token',
      headers: { ...this.headers(usage, limit), 'retry-after': String(retryAfter), 'retry-after-ms': String(wait) } };
  }

  headers({ requests, tokens }, limit) {
    const now = this.now();
    for (const window of [requests, tokens]) window.expire(now);
    // Microsoft gives no unit for the reset headers. Whole seconds fit its examples.
    return { 'x-ratelimit-limit-requests': String(limit.requests), 'x-ratelimit-limit-tokens': String(limit.tokens),
      'x-ratelimit-remaining-requests': String(Math.max(0, limit.requests - requests.total)),
      'x-ratelimit-remaining-tokens': String(Math.max(0, limit.tokens - tokens.total)),
      'x-ratelimit-reset-requests': String(Math.ceil(requests.waitEmpty(now) / 1000)), 'x-ratelimit-reset-tokens': String(Math.ceil(tokens.waitEmpty(now) / 1000)) };
  }
}

// What was used in the last `ms` milliseconds, oldest first, with a running total.
class UsageWindow {
  constructor(ms) { this.ms = ms; this.entries = []; this.total = 0; }

  add(at, amount) { const entry = { at, amount }; this.entries.push(entry); this.total += amount; return entry; }

  correct(entry, amount) { if (!entry.expired) { this.total += amount - entry.amount; entry.amount = amount; } }

  expire(now) {
    let gone = 0;
    for (; gone < this.entries.length && now - this.entries[gone].at >= this.ms; gone += 1) { this.entries[gone].expired = true; this.total -= this.entries[gone].amount; }
    if (gone) this.entries.splice(0, gone);
  }

  waitEmpty(now) { return this.entries.length ? this.entries.at(-1).at + this.ms - now : 0; }

  /** The time until enough of the oldest entries have left for the total to be below `limit`. */
  waitBelow(limit, now) {
    if (this.total < limit) return 0;
    let left = this.total;
    return this.entries.find(entry => (left -= entry.amount) < limit).at + this.ms - now;
  }
}

/** The 429 body Azure returns when a deployment's rate limit is exceeded. */
export function rateLimitedBody({ operation, apiVersion, reason, retryAfter, tier }) {
  return { error: { code: '429', message: `Requests to the ${operation} Operation under Azure OpenAI API version ${apiVersion} have exceeded ${reason} rate limit of your current ${tier} pricing tier. Please retry after ${retryAfter} second${retryAfter === 1 ? '' : 's'}. Please go here: https://aka.ms/oai/quotaincrease if you would like to further increase the default rate limit.` } };
}
