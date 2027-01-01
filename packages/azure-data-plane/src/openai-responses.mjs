import { boundedRegexTest } from '../../core/src/bounded-regex.mjs';
import { randomBytes } from 'node:crypto';
import { booleanProblem, invalidRequest, localParameterProblem, responsesContextProblem, localChoice, scriptResponsesDefaults, shown } from './openai-contract.mjs';
import { countChatPromptTokens, countTokens } from './openai-tokens.mjs';

// Azure OpenAI Responses API emulation on top of a local OpenAI-compatible chat endpoint.
// Error bodies follow the OpenAI-compatible shape Azure returns on the v1 surface.

const maxStoredResponses = 1000;
const hex = bytes => randomBytes(bytes).toString('hex');
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
// Parameters the local engine cannot apply, with the value that has no effect (null when there is none).
const localDefaults = { background: false, include: [], top_logprobs: 0, reasoning: {}, truncation: 'disabled', max_tool_calls: null,
  prompt: null, conversation: null, context_management: null };
const parameters = new Set([...Object.keys(localDefaults), 'input', 'instructions', 'max_output_tokens', 'metadata', 'model', 'parallel_tool_calls',
  'previous_response_id', 'prompt_cache_key', 'prompt_cache_retention', 'safety_identifier', 'service_tier', 'store', 'stream', 'stream_options',
  'temperature', 'text', 'tool_choice', 'tools', 'top_p', 'user', 'user_security_context']);
const callName = /^[a-zA-Z0-9_-]{1,64}$/;

/** Builds an OpenAI-style id such as resp_<48 hex>. */
export const openAiId = prefix => `${prefix}_${hex(24)}`;

/** An error rendered as the OpenAI-compatible error body. */
export class OpenAiError extends Error {
  constructor(status, message, { type = 'invalid_request_error', param = null, code = null } = {}) {
    super(message); this.status = status; this.type = type; this.param = param; this.code = code;
  }
  body() { return { error: { message: this.message, type: this.type, param: this.param, code: this.code } }; }
}

const invalid = (message, param = null, code = null) => new OpenAiError(400, message, { param, code });
export const malformedBody = () => invalid("We could not parse the JSON body of your request. (HINT: This likely means you aren't using your HTTP library correctly. The OpenAI API expects a JSON payload, but what was sent was not valid JSON. If you have trouble figuring out how to fix this, please contact us through our help center at help.openai.com.)");
export const missingParameter = name => invalid(`Missing required parameter: '${name}'.`, name, 'missing_required_parameter');
const responseNotFound = id => new OpenAiError(404, `Response with id '${id}' not found.`);

function typeMatches(type, value) {
  switch (type) {
    case 'object': return isObject(value);
    case 'array': return Array.isArray(value);
    case 'string': return typeof value === 'string';
    case 'integer': return Number.isInteger(value);
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'boolean': return typeof value === 'boolean';
    case 'null': return value === null;
    default: return true;
  }
}

function resolve(schema, root) {
  const ref = schema?.$ref;
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return schema;
  return ref.slice(2).split('/').reduce((node, key) => node?.[key.replace(/~1/g, '/').replace(/~0/g, '~')], root) ?? {};
}

/** Whether `text` has at least `count` characters as JSON Schema counts them, which is not in UTF-16 units. */
function hasCharacters(text, count) {
  if (text.length < count || text.length >= 2 * count) return text.length >= count;
  let found = 0;
  for (const _ of text) if ((found += 1) >= count) return true;
  return false;
}

/** Validates a value against the JSON Schema subset structured outputs support; returns error strings. */
export function schemaErrors(schema, value, root = schema, path = '$') {
  schema = resolve(schema, root);
  if (!isObject(schema)) return [];
  const same = other => JSON.stringify(other) === JSON.stringify(value);
  for (const key of ['anyOf', 'oneOf']) {
    if (Array.isArray(schema[key]) && !schema[key].some(branch => !schemaErrors(branch, value, root, path).length)) return [`${path} matches no ${key} branch`];
  }
  if (Array.isArray(schema.allOf)) { const errors = schema.allOf.flatMap(part => schemaErrors(part, value, root, path)); if (errors.length) return errors; }
  if ('const' in schema && !same(schema.const)) return [`${path} must equal ${JSON.stringify(schema.const)}`];
  if (Array.isArray(schema.enum) && !schema.enum.some(same)) return [`${path} must be one of ${JSON.stringify(schema.enum)}`];
  const types = schema.type === undefined ? null : [].concat(schema.type);
  if (types && !types.some(type => typeMatches(type, value))) return [`${path} must be ${types.join(' or ')}`];
  const errors = [];
  if (isObject(value)) {
    for (const key of Array.isArray(schema.required) ? schema.required : []) if (!(key in value)) errors.push(`${path}.${key} is required`);
    for (const [key, item] of Object.entries(value)) {
      if (isObject(schema.properties) && key in schema.properties) errors.push(...schemaErrors(schema.properties[key], item, root, `${path}.${key}`));
      else if (schema.additionalProperties === false) errors.push(`${path}.${key} is not allowed`);
      else if (isObject(schema.additionalProperties)) errors.push(...schemaErrors(schema.additionalProperties, item, root, `${path}.${key}`));
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${path} needs at least ${schema.minItems} items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${path} allows at most ${schema.maxItems} items`);
    if (isObject(schema.items)) value.forEach((item, index) => errors.push(...schemaErrors(schema.items, item, root, `${path}[${index}]`)));
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && !hasCharacters(value, schema.minLength)) errors.push(`${path} is shorter than ${schema.minLength}`);
    if (schema.maxLength !== undefined && hasCharacters(value, schema.maxLength + 1)) errors.push(`${path} is longer than ${schema.maxLength}`);
    if (typeof schema.pattern === 'string' && boundedRegexTest(schema.pattern, 'u', value) !== true) errors.push(`${path} does not match ${schema.pattern}`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path} is below ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path} is above ${schema.maximum}`);
  }
  return errors;
}

// Visits a schema and the schemas inside it, outer ones first. It keeps its own stack, so deep nesting cannot exhaust the call stack.
function* schemaNodes(schema, maps) {
  const stack = [{ schema }];
  while (stack.length) {
    const node = stack.pop();
    if (!isObject(node.schema)) continue;
    yield node;
    const children = maps.flatMap(map => Object.entries(node.schema[map] ?? {}).map(([key, child]) => ({ schema: child, parent: node, part: [map, key] })));
    if (isObject(node.schema.items)) children.push({ schema: node.schema.items, parent: node, part: ['items'] });
    if (Array.isArray(node.schema.anyOf)) node.schema.anyOf.forEach((child, index) => children.push({ schema: child, parent: node, part: ['anyOf', String(index)] }));
    while (children.length) stack.push(children.pop());
  }
}

function contextLabel(node) {
  const context = [];
  for (let at = node; at.parent; at = at.parent) context.push(...at.part.toReversed());
  return `context=(${context.reverse().map(part => `'${part}'`).join(', ')}${context.length === 1 ? ',' : ''})`;
}

/** Returns the first strict-mode violation in a schema, worded as OpenAI reports it, or null. */
export function strictSchemaProblem(root) {
  for (const node of schemaNodes(root, ['properties', '$defs', 'definitions'])) {
    const { schema } = node;
    if (![].concat(schema.type ?? []).includes('object') && !isObject(schema.properties)) continue;
    if (schema.additionalProperties !== false) return `In ${contextLabel(node)}, 'additionalProperties' is required to be supplied and to be false.`;
    const keys = Object.keys(schema.properties ?? {});
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    const missing = keys.find(key => !required.has(key));
    if (missing !== undefined || !Array.isArray(schema.required) && keys.length) {
      return `In ${contextLabel(node)}, 'required' is required to be supplied and to be an array including every key in properties. Missing '${missing ?? keys[0]}'.`;
    }
  }
  return null;
}

// Every schema type must be a JSON Schema type; OpenAI validates function parameters against the metaschema.
const jsonSchemaTypes = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
export function schemaTypeProblem(root) {
  for (const node of schemaNodes(root, ['properties'])) {
    const unknown = [].concat(node.schema.type ?? []).find(type => !jsonSchemaTypes.has(type));
    if (unknown !== undefined) return `In ${contextLabel(node)}, ${JSON.stringify(unknown)} is not valid under any of the given schemas.`;
  }
  return null;
}

function rootTypeProblem(schema) {
  const type = schema?.type;
  return type === 'object' ? null : `schema must be a JSON Schema of 'type: "object"', got 'type: "${type === undefined ? 'None' : shown(type)}"'.`;
}

function normalizeTools(tools) {
  if (tools === undefined || tools === null) return [];
  if (!Array.isArray(tools)) throw invalid("Invalid type for 'tools': expected an array, but got an object instead.", 'tools', 'invalid_type');
  return tools.map((tool, index) => {
    if (!isObject(tool) || tool.type !== 'function') {
      throw invalid(`GlobalStack emulates only function tools; tool type '${shown(tool?.type)}' is not supported locally.`, `tools[${index}].type`, 'GlobalStackUnsupportedTool');
    }
    if (typeof tool.name !== 'string') throw missingParameter(`tools[${index}].name`);
    if (!callName.test(tool.name)) throw invalid(`Invalid 'tools[${index}].name': string does not match pattern. Expected a string that matches the pattern '^[a-zA-Z0-9_-]+$'.`, `tools[${index}].name`, 'invalid_value');
    const parameters = tool.parameters ?? null;
    const param = `tools[${index}].parameters`;
    if (parameters !== null) {
      const problem = rootTypeProblem(parameters) ?? schemaTypeProblem(parameters) ?? (tool.strict === true ? strictSchemaProblem(parameters) : null);
      if (problem) throw invalid(`Invalid schema for function '${tool.name}': ${problem}`, param, 'invalid_function_parameters');
    }
    // Responses defaults strict to true; a schema that cannot be strict is accepted as non-strict (see report).
    const strict = tool.strict ?? (parameters !== null && !strictSchemaProblem(parameters));
    return { type: 'function', description: tool.description ?? null, name: tool.name, parameters, strict };
  });
}

function normalizeToolChoice(choice, tools) {
  if (choice === undefined || choice === null) return 'auto';
  if (typeof choice === 'string') {
    if (!['auto', 'none', 'required'].includes(choice)) throw invalid(`Invalid value: '${choice}'. Supported values are: 'none', 'auto', and 'required'.`, 'tool_choice', 'invalid_value');
    if (choice === 'required' && !tools.length) throw invalid("Tool choice 'required' must be specified with 'tools' parameter.", 'tool_choice');
    return choice;
  }
  if (isObject(choice) && choice.type === 'function' && typeof choice.name === 'string') {
    if (!tools.some(tool => tool.name === choice.name)) throw invalid("Tool choice 'function' not found in 'tools' parameter.", 'tool_choice');
    return { type: 'function', name: choice.name };
  }
  throw invalid("Invalid value for 'tool_choice'.", 'tool_choice', 'invalid_value');
}

function normalizeFormat(text, at = { type: 'text.format.type', name: 'text.format.name', schema: 'text.format.schema', invalid: 'text.format.schema' }) {
  const format = text?.format;
  if (format === undefined || format === null || format?.type === 'text') return { type: 'text' };
  if (format?.type === 'json_object') return { type: 'json_object' };
  if (format?.type !== 'json_schema') throw invalid(`Invalid value: '${shown(format?.type)}'. Supported values are: 'text', 'json_object', and 'json_schema'.`, at.type, 'invalid_value');
  if (typeof format.name !== 'string') throw missingParameter(at.name);
  if (!callName.test(format.name)) throw invalid(`Invalid '${at.name}': string does not match pattern. Expected a string that matches the pattern '^[a-zA-Z0-9_-]+$'.`, at.name, 'invalid_value');
  if (!isObject(format.schema)) throw missingParameter(at.schema);
  const problem = rootTypeProblem(format.schema) ?? (format.strict === true ? strictSchemaProblem(format.schema) : null);
  if (problem) throw invalid(`Invalid schema for response_format '${format.name}': ${problem}`, at.invalid, 'invalid_json_schema');
  return { type: 'json_schema', description: format.description ?? null, name: format.name, schema: format.schema, strict: format.strict === true };
}

/** Checks a chat response_format with the rules of the Responses text.format; throws an OpenAiError. */
export function validateChatFormat(format) {
  if (format === undefined || format === null) return;
  if (!isObject(format)) throw invalid("Invalid type for 'response_format': expected an object.", 'response_format', 'invalid_type');
  if (format.type === undefined) throw missingParameter('response_format.type');
  if (format.type === 'json_schema' && !isObject(format.json_schema)) throw missingParameter('response_format.json_schema');
  normalizeFormat({ format: { ...format.json_schema, type: format.type } }, { type: 'response_format.type', name: 'response_format.json_schema.name',
    schema: 'response_format.json_schema.schema', invalid: 'response_format' });
}

const textOf = content => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(part => typeof part === 'string' ? part : part?.text ?? part?.refusal ?? '').join('') : '';

function normalizeInput(input) {
  if (typeof input === 'string') return [{ id: openAiId('msg'), type: 'message', role: 'user', content: [{ type: 'input_text', text: input }] }];
  if (!Array.isArray(input)) throw invalid("Invalid type for 'input': expected one of a string or array of input items, but got an object instead.", 'input', 'invalid_type');
  return input.map((item, index) => {
    const type = item?.type ?? (item?.role ? 'message' : undefined);
    if (type === 'message') {
      if (!['user', 'assistant', 'system', 'developer'].includes(item.role)) throw invalid(`Invalid value: '${shown(item.role)}'. Supported values are: 'assistant', 'system', 'developer', and 'user'.`, `input[${index}].role`, 'invalid_value');
      const content = typeof item.content === 'string' ? [{ type: item.role === 'assistant' ? 'output_text' : 'input_text', text: item.content }] : item.content;
      if (!Array.isArray(content)) throw missingParameter(`input[${index}].content`);
      return { id: item.id ?? openAiId('msg'), type, role: item.role, content };
    }
    if (type === 'function_call') {
      if (typeof item.call_id !== 'string' || typeof item.name !== 'string') throw missingParameter(`input[${index}].call_id`);
      return { id: item.id ?? openAiId('fc'), type, call_id: item.call_id, name: item.name, arguments: String(item.arguments ?? '{}'), status: 'completed' };
    }
    if (type === 'function_call_output') {
      if (typeof item.call_id !== 'string') throw missingParameter(`input[${index}].call_id`);
      if (item.output === undefined) throw missingParameter(`input[${index}].output`);
      return { id: item.id ?? openAiId('fco'), type, call_id: item.call_id, output: typeof item.output === 'string' ? item.output : JSON.stringify(item.output), status: 'completed' };
    }
    throw invalid(`Invalid value: '${shown(type)}'. GlobalStack supports input items of type 'message', 'function_call' and 'function_call_output'.`, `input[${index}].type`, 'invalid_value');
  });
}

function chatMessages(items) {
  const messages = [];
  for (const item of items) {
    if (item.type === 'message') messages.push({ role: item.role === 'developer' ? 'system' : item.role, content: textOf(item.content) });
    else if (item.type === 'function_call') {
      const call = { id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments } };
      const last = messages.at(-1);
      if (last?.role === 'assistant' && last.tool_calls) last.tool_calls.push(call); else messages.push({ role: 'assistant', content: '', tool_calls: [call] });
    } else if (item.type === 'function_call_output') messages.push({ role: 'tool', tool_call_id: item.call_id, content: item.output });
  }
  return messages;
}

const parseJson = text => { try { return { value: JSON.parse(text) }; } catch { return null; } };

/** Stateless validation of a Responses request, shared by the local engine and the proxy and replay backends. */
export function validateResponsesRequest(body) {
  if (!isObject(body)) throw malformedBody();
  const tools = normalizeTools(body.tools);
  const toolChoice = normalizeToolChoice(body.tool_choice, tools);
  const format = normalizeFormat(body.text);
  const maxOutput = body.max_output_tokens ?? null;
  if (maxOutput !== null && (!Number.isInteger(maxOutput) || maxOutput < 16)) {
    throw invalid(`Invalid 'max_output_tokens': integer below minimum value. Expected a value >= 16, but got ${shown(maxOutput)} instead.`, 'max_output_tokens', 'integer_below_min_value');
  }
  if (body.instructions !== undefined && body.instructions !== null && typeof body.instructions !== 'string') {
    throw invalid("Invalid type for 'instructions': expected a string, but got an object instead.", 'instructions', 'invalid_type');
  }
  if (body.input === undefined && (body.previous_response_id ?? body.prompt ?? null) === null) throw missingParameter('input');
  if (body.input !== undefined) normalizeInput(body.input);
  return { tools, toolChoice, format, maxOutput };
}

/** The error for a valid request that the local model, or a script in its place, cannot serve as asked, else null. */
export function localResponsesProblem(body, scripted) {
  const wrongType = booleanProblem(body, 'parallel_tool_calls');
  // A script ignores a prompt next to an input, but it cannot take the input from one.
  const scriptDefaults = body.input === undefined && (body.previous_response_id ?? null) === null ? { ...scriptResponsesDefaults, prompt: null } : scriptResponsesDefaults;
  if (wrongType || scripted) return wrongType ?? localParameterProblem(body, scriptDefaults, 'A scripted answer');
  const unknown = Object.keys(body).find(key => !parameters.has(key));
  return unknown !== undefined ? invalidRequest(`Unrecognized request argument supplied: ${unknown}`)
    : localParameterProblem(body, localDefaults) ?? localParameterProblem(body.text ?? {}, { verbosity: 'medium' });
}

/** Runs one Responses API turn against the local model; `local(path, body)` posts to the OpenAI-compatible server. */
export class ResponsesEngine {
  constructor({ local }) { this.local = local; }

  stored(account) { account.responses ??= new Map(); return account.responses; }

  get(account, id) {
    const entry = this.stored(account).get(id);
    if (!entry) throw responseNotFound(id);
    return entry;
  }

  delete(account, id) {
    if (!this.stored(account).delete(id)) throw responseNotFound(id);
    return { id, object: 'response.deleted', deleted: true };
  }

  /** Creates a response. `onInput` gets the number of input tokens before a model is asked. */
  async create(account, deployment, body, onInput) {
    const { tools, toolChoice, format, maxOutput } = validateResponsesRequest(body);
    let previous = null;
    if (body.previous_response_id !== undefined && body.previous_response_id !== null) {
      previous = this.stored(account).get(body.previous_response_id);
      if (!previous) throw invalid(`Previous response with id '${shown(body.previous_response_id)}' not found.`, 'previous_response_id', 'previous_response_not_found');
    }
    if (body.input === undefined && !previous) throw missingParameter('input');
    const input = body.input === undefined ? [] : normalizeInput(body.input);
    const history = previous?.items ?? [];
    const calls = new Set([...history, ...input].filter(item => item.type === 'function_call').map(item => item.call_id));
    const answered = new Set(input.filter(item => item.type === 'function_call_output').map(item => item.call_id));
    const orphan = [...answered].find(id => !calls.has(id));
    if (orphan) throw invalid(`No tool call found for function call output with call_id ${orphan}.`, 'input');
    const pending = (previous?.response.output ?? []).find(item => item.type === 'function_call' && !answered.has(item.call_id));
    if (pending) throw invalid(`No tool output found for function call ${pending.call_id}.`, 'input');
    const messages = [...(body.instructions ? [{ role: 'system', content: body.instructions }] : []), ...chatMessages([...history, ...input])];
    if (format.type === 'json_object' && !/json/i.test(messages.map(message => message.content).join('\n'))) {
      throw invalid("Response input messages must contain the word 'json' in some form to use 'text.format' of type 'json_object'.", 'input');
    }
    const encoding = deployment.model.encoding;
    const inputTokens = countChatPromptTokens(messages, { encoding, tools });
    const overflow = responsesContextProblem(deployment.model, inputTokens);
    if (overflow) throw new OpenAiError(overflow.status, overflow.body.error.message, overflow.body.error);
    onInput?.(inputTokens);
    const turn = await this.generate({ model: deployment.model.localModel, messages, tools, toolChoice, format,
      maxTokens: maxOutput ?? undefined, temperature: body.temperature, topP: body.top_p, parallel: body.parallel_tool_calls });
    const outputTokens = turn.output.flatMap(item => item.type === 'message' ? item.content.map(part => part.text ?? part.refusal) : `${item.name}${item.arguments}`)
      .reduce((sum, text) => sum + countTokens(text, encoding), 0);
    const { name, version } = deployment.resource.properties.model;
    const response = {
      id: openAiId('resp'), object: 'response', created_at: Math.floor(Date.now() / 1000),
      status: turn.truncated ? 'incomplete' : 'completed', background: false, error: null,
      incomplete_details: turn.truncated ? { reason: 'max_output_tokens' } : null,
      instructions: body.instructions ?? null, max_output_tokens: maxOutput, model: `${name}-${version}`,
      output: turn.output, parallel_tool_calls: body.parallel_tool_calls ?? true, previous_response_id: body.previous_response_id ?? null,
      reasoning: { effort: null, summary: null }, store: body.store !== false, temperature: body.temperature ?? 1,
      text: { format }, tool_choice: toolChoice, tools, top_p: body.top_p ?? 1, truncation: body.truncation ?? 'disabled',
      usage: { input_tokens: inputTokens, input_tokens_details: { cached_tokens: 0 }, output_tokens: outputTokens,
        output_tokens_details: { reasoning_tokens: 0 }, total_tokens: inputTokens + outputTokens },
      user: body.user ?? null, metadata: isObject(body.metadata) ? body.metadata : {},
    };
    if (response.store) {
      const stored = this.stored(account);
      stored.set(response.id, { response, input, items: [...history, ...input, ...turn.output] });
      while (stored.size > maxStoredResponses) stored.delete(stored.keys().next().value);
    }
    return response;
  }

  async chat(request, usage) {
    const local = await this.local('/v1/chat/completions', { ...request, stream: false });
    usage.inputTokens += local?.usage?.prompt_tokens ?? 0; usage.outputTokens += local?.usage?.completion_tokens ?? 0;
    const choice = localChoice(local);
    if (choice.finish_reason === 'length') usage.truncated = true;
    return choice.message;
  }

  // Asks for arguments with the tool's schema as a decoding constraint, so a forced call parses unless the model refuses.
  async forcedCall(base, tool, usage) {
    const schema = tool.parameters ?? { type: 'object', properties: {}, additionalProperties: false };
    const prompt = `Call the function ${tool.name}${tool.description ? ` (${tool.description})` : ''}. Reply with only the JSON object of its arguments.`;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const message = await this.chat({ ...base, messages: [...base.messages, { role: 'user', content: prompt }],
        response_format: { type: 'json_schema', json_schema: { name: tool.name, strict: true, schema } } }, usage);
      if (message.refusal) return answerMessage(message);
      const parsed = parseJson(String(message.content ?? '').trim());
      if (parsed && isObject(parsed.value) && !schemaErrors(schema, parsed.value).length) return functionCall(tool.name, JSON.stringify(parsed.value));
    }
    throw Object.assign(new Error(`The local model did not produce valid arguments for ${tool.name}`), { status: 502 });
  }

  async generate({ model, messages, tools, toolChoice, format, maxTokens, temperature, topP, parallel }) {
    const usage = { inputTokens: 0, outputTokens: 0, truncated: false };
    const base = { model, messages, ...(temperature !== undefined ? { temperature } : {}), ...(topP !== undefined ? { top_p: topP } : {}),
      ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}) };
    const byName = new Map(tools.map(tool => [tool.name, tool]));
    const done = output => ({ output, ...usage });
    const forced = typeof toolChoice === 'object' ? byName.get(toolChoice.name) : toolChoice === 'required' && tools.length === 1 ? tools[0] : null;
    if (forced) return done([await this.forcedCall(base, forced, usage)]);
    if (tools.length && toolChoice !== 'none') {
      const localTools = tools.map(tool => ({ type: 'function', function: { name: tool.name, description: tool.description ?? undefined,
        parameters: tool.parameters ?? { type: 'object', properties: {} } } }));
      const message = await this.chat({ ...base, tools: localTools, ...(typeof parallel === 'boolean' ? { parallel_tool_calls: parallel } : {}) }, usage);
      const output = message.refusal ? [answerMessage(message)] : [];
      let refused = output.length > 0;
      for (const call of message.tool_calls ?? []) {
        const tool = byName.get(call.function?.name);
        if (!tool) continue;
        const raw = call.function.arguments;
        const parsed = typeof raw === 'string' ? parseJson(raw) : { value: raw };
        const valid = parsed && isObject(parsed.value) && (!tool.parameters || !schemaErrors(tool.parameters, parsed.value).length);
        // After a refusal the model is not asked again, so a malformed call is left out.
        if (!valid && refused) continue;
        const item = valid ? functionCall(tool.name, JSON.stringify(parsed.value)) : await this.forcedCall(base, tool, usage);
        if (item.type === 'message') refused = true;
        output.push(item);
        // The model server may ignore parallel_tool_calls, so the limit of one call is kept here.
        if (parallel === false && item.type === 'function_call') break;
      }
      if (output.length) return done(output);
      if (toolChoice === 'required') {
        const names = tools.map(tool => tool.name);
        const pick = await this.chat({ ...base, messages: [...messages, { role: 'user', content: `Choose the function to call next from: ${names.join(', ')}. Reply with JSON.` }],
          response_format: { type: 'json_schema', json_schema: { name: 'choice', strict: true, schema: { type: 'object', properties: { name: { type: 'string', enum: names } }, required: ['name'], additionalProperties: false } } } }, usage);
        if (pick.refusal) return done([answerMessage(pick)]);
        const chosen = byName.get(parseJson(String(pick.content ?? '').trim())?.value?.name) ?? tools[0];
        return done([await this.forcedCall(base, chosen, usage)]);
      }
      if (format.type === 'text') return done([textMessage(message.content ?? '')]);
    }
    if (format.type === 'text') return done([answerMessage(await this.chat(base, usage))]);
    const responseFormat = format.type === 'json_object' ? { type: 'json_object' }
      : { type: 'json_schema', json_schema: { name: format.name, strict: format.strict, schema: format.schema } };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const message = await this.chat({ ...base, response_format: responseFormat }, usage);
      if (message.refusal) return done([answerMessage(message)]);
      const parsed = parseJson(String(message.content ?? '').trim());
      const valid = parsed && (format.type === 'json_object' ? isObject(parsed.value) : !format.strict || !schemaErrors(format.schema, parsed.value).length);
      if (valid) return done([textMessage(JSON.stringify(parsed.value))]);
    }
    throw Object.assign(new Error('The local model did not produce output matching the requested format'), { status: 502 });
  }
}

const textMessage = text => ({ id: openAiId('msg'), type: 'message', status: 'completed', role: 'assistant',
  content: [{ type: 'output_text', annotations: [], logprobs: [], text: String(text).trim() }] });
/** The message for a chat answer: its text, its refusal, or both. */
function answerMessage({ content, refusal }) {
  const message = textMessage(content ?? '');
  if (refusal) message.content = [...(message.content[0].text ? message.content : []), { type: 'refusal', refusal: refusal.trim() }];
  return message;
}
const functionCall = (name, args) => ({ id: openAiId('fc'), type: 'function_call', status: 'completed', arguments: args, call_id: `call_${hex(12)}`, name });

/** Writes a finished response as the Responses API server-sent event sequence. */
export function writeResponseStream(res, response, headers = {}) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', ...headers });
  let sequence = 0;
  const emit = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...data })}\n\n`);
  const pending = { ...response, status: 'in_progress', output: [], usage: null, incomplete_details: null };
  emit('response.created', { response: pending });
  emit('response.in_progress', { response: pending });
  response.output.forEach((item, outputIndex) => {
    if (item.type === 'message') {
      emit('response.output_item.added', { output_index: outputIndex, item: { ...item, status: 'in_progress', content: [] } });
      item.content.forEach((part, contentIndex) => {
        const at = { item_id: item.id, output_index: outputIndex, content_index: contentIndex };
        if (part.type === 'refusal') {
          emit('response.content_part.added', { ...at, part: { ...part, refusal: '' } });
          emit('response.refusal.delta', { ...at, delta: part.refusal });
          emit('response.refusal.done', { ...at, refusal: part.refusal });
        } else {
          emit('response.content_part.added', { ...at, part: { ...part, text: '' } });
          emit('response.output_text.delta', { ...at, delta: part.text, logprobs: [] });
          emit('response.output_text.done', { ...at, text: part.text, logprobs: [] });
        }
        emit('response.content_part.done', { ...at, part });
      });
    } else {
      emit('response.output_item.added', { output_index: outputIndex, item: { ...item, status: 'in_progress', arguments: '' } });
      emit('response.function_call_arguments.delta', { item_id: item.id, output_index: outputIndex, delta: item.arguments });
      emit('response.function_call_arguments.done', { item_id: item.id, output_index: outputIndex, arguments: item.arguments });
    }
    emit('response.output_item.done', { output_index: outputIndex, item });
  });
  emit(response.status === 'incomplete' ? 'response.incomplete' : 'response.completed', { response });
  res.end();
}
