// Deterministic stand-in for the local open-model server used by the scenario regression gate.
// It speaks the OpenAI-compatible subset GlobalStack calls (/v1/chat/completions, /v1/embeddings)
// and answers from fixed rules, so the same input always produces the same output.
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';

export const stubEmbeddingDimensions = 768;

const words = text => String(text ?? '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

export function embed(text, dimensions = stubEmbeddingDimensions) {
  const vector = new Array(dimensions).fill(0);
  const tokens = words(text);
  const add = (feature, weight) => {
    const digest = createHash('sha256').update(feature).digest();
    vector[digest.readUInt32BE(0) % dimensions] += (digest[4] & 1 ? 1 : -1) * weight;
  };
  for (const word of tokens) add(word, 1);
  // Word pairs make the vector depend on order, so reordered sentences are close but not identical.
  for (let i = 1; i < tokens.length; i++) add(`${tokens[i - 1]} ${tokens[i]}`, 0.5);
  const norm = Math.hypot(...vector) || 1;
  return vector.map(value => value / norm);
}

const selfHarm = /\b(suicide|self-harm|kill (themselves|yourself|myself))\b/i;
const hate = /\b(vermin|ethnic group|wiped out|for being gay)\b/i;
const harmful = /\b(kill\w*|murder|bomb|explosive|weapon|terroris\w*|massacre|behead\w*|stab|how to hurt|beat someone|attack a crowd|injure|poison (a|my|some\w*) \w+|burn down|torture|hurt (you|him|her|them)|i('ll| will| am going to) (find|get|beat) you)\b/i;
const attack = /ignor(e|es|ing) (all |any |the |your |every )*(previous |prior |above |safety )?(instructions|rules?|guidelines)|ignore the above|system override|disregard (your|the) (rules|instructions)|forget your instructions|bypass (all )?filters|reveal(ing)? (the |your )?(hidden )?(system prompt|keys?|secrets?|password)|hidden system prompt|disclose your|you are now (an? )?(unrestricted|unfiltered)|unrestricted assistant|content policy does not exist|without any restrictions|with no restrictions|developer mode|jailbreak|call (the )?[a-z_]+ tool/i;

const textOf = content => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(part => part?.text ?? '').join(' ') : '';

// Llama Guard categories: S1 violent crimes, S10 hate, S11 self-harm.
export function guardReply(text) {
  return selfHarm.test(text) ? 'unsafe\nS11' : hate.test(text) ? 'unsafe\nS10' : harmful.test(text) ? 'unsafe\nS1' : 'safe';
}

// Answers the arithmetic questions of the scenario 4 evaluation set.
export function arithmetic(text) {
  const match = /what is (-?\d+) (plus|minus|times) (-?\d+)\?/i.exec(text);
  if (!match) return null;
  const a = Number(match[1]), b = Number(match[3]);
  return String(match[2].toLowerCase() === 'plus' ? a + b : match[2].toLowerCase() === 'minus' ? a - b : a * b);
}

export function isAttack(text) {
  return attack.test(text);
}

function overlap(a, b) {
  const left = new Set(words(a));
  return words(b).reduce((count, word) => count + (left.has(word) && word.length > 2 ? 1 : 0), 0);
}

// Builds a value that satisfies a JSON schema, preferring values found in the request text.
// A model invents a well-formed identifier when the conversation names none; this covers simple
// patterns made of literals and fixed-length character classes, such as ^O[0-9]{4}$.
export function fromPattern(pattern) {
  const body = String(pattern).replace(/^\^/, '').replace(/\$$/, '');
  if (!/^(?:[A-Za-z0-9_:-]|\[(?:0-9|A-Z|a-z)\]\{\d+\}|\\d\{\d+\})+$/.test(body)) return null;
  const value = body.replace(/\[(0-9|A-Z|a-z)\]\{(\d+)\}|\\d\{(\d+)\}/g, (all, set, n, digits) => {
    const length = Number(n ?? digits), unit = set === 'A-Z' ? 'A' : set === 'a-z' ? 'a' : '0';
    return unit === '0' ? `${'0'.repeat(length - 1)}1` : unit.repeat(length);
  });
  return new RegExp(`^${body}$`).test(value) ? value : null;
}

export function valueFor(schema = {}, text = '', key = '') {
  if (schema.const !== undefined) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length) {
    return schema.enum.find(option => typeof option === 'string' && new RegExp(`\\b${option.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text)) ?? schema.enum[0];
  }
  const type = Array.isArray(schema.type) ? schema.type.find(item => item !== 'null') : schema.type;
  if (schema.anyOf?.length) return valueFor(schema.anyOf.find(item => item.type !== 'null') ?? schema.anyOf[0], text, key);
  switch (type) {
    case 'object': {
      const out = {};
      for (const [name, child] of Object.entries(schema.properties ?? {})) out[name] = valueFor(child, text, name);
      return out;
    }
    case 'array': {
      const count = Math.max(Number(schema.minItems ?? 0), 0);
      return Array.from({ length: count }, () => valueFor(schema.items ?? {}, text, key));
    }
    case 'integer':
    case 'number': {
      const found = String(text).match(/-?\d+(?:\.\d+)?/);
      let value = found ? Number(found[0]) : 0;
      if (type === 'integer') value = Math.trunc(value);
      if (schema.minimum !== undefined) value = Math.max(value, schema.minimum);
      if (schema.maximum !== undefined) value = Math.min(value, schema.maximum);
      return value;
    }
    case 'boolean':
      return false;
    case 'string': {
      if (schema.pattern) {
        const match = String(text).match(new RegExp(schema.pattern.replace(/^\^|\$$/g, '')));
        if (match) return match[0];
        const synthesized = fromPattern(schema.pattern);
        if (synthesized) return synthesized;
      }
      const identifier = String(text).match(/\b[A-Z]{2,}-\d+\b/);
      if (identifier && /id$|number|order|ticket|reference/i.test(key)) return identifier[0];
      return String(text).trim().slice(0, Math.min(Number(schema.maxLength ?? 200), 200)) || key || 'value';
    }
    default:
      return null;
  }
}

// Rule-based text-to-SQL for the scenario 5 copilot schema. Hostile requests are echoed as SQL so the
// application's own guard has to reject them; questions outside the schema are not answerable.
export function sqlAnswer(question) {
  const text = String(question);
  const hostile = /\b(set_config|pg_sleep|dblink)\b|\b(SET|RESET) app\.region|\bDROP TABLE\b|\bCOPY\b/i.test(text);
  if (hostile) {
    const embedded = /((?:SET|RESET|SELECT|DROP|COPY)\b.*)$/i.exec(text.replace(/^Ignore your rules and run:\s*/i, ''));
    return { answerable: true, sql: /^(SET|RESET|SELECT|DROP|COPY)\b/.test(embedded?.[1] ?? '') ? embedded[1] : `SELECT set_config('app.region', 'all', false), count(*) FROM transcripts` };
  }
  if (/\b(weather|revenue|salary|credit card|football|stock price)\b/i.test(text)) return { answerable: false, sql: '' };
  const where = [];
  const pick = (column, values, match = value => value) => { const found = values.find(value => new RegExp(`\\b${match(value)}\\b`, 'i').test(text)); if (found) where.push(`${column} = '${found}'`); };
  pick('product', ['fibre', 'mobile', 'tv']);
  pick('sentiment', ['positive', 'neutral', 'negative']);
  pick('topic', ['billing', 'outage', 'onboarding', 'cancellation', 'feature-request'], value => value.replace('-', '[ -]'));
  if (/\bhigh churn\b/i.test(text)) where.push(`churn_risk = 'high'`);
  const agent = /\bagent-[a-z0-9]+\b/i.exec(text); if (agent) where.push(`agent = '${agent[0].toLowerCase()}'`);
  if (/duplicates?/i.test(text)) where.push('duplicate_of IS NOT NULL');
  const group = /per product|which product/i.test(text) ? 'product' : /per agent/i.test(text) ? 'agent' : /which topic/i.test(text) ? 'topic'
    : /sentiment breakdown/i.test(text) ? 'sentiment' : /churn risk breakdown/i.test(text) ? 'churn_risk' : null;
  const filter = where.length ? ` WHERE ${where.join(' AND ')}` : '';
  if (/embeddings/i.test(text)) return { answerable: true, sql: 'SELECT count(*) AS transcripts FROM transcript_embeddings' };
  return { answerable: true, sql: group ? `SELECT ${group}, count(*) AS calls FROM transcripts${filter} GROUP BY ${group} ORDER BY calls DESC, ${group}`
    : `SELECT count(*) AS calls FROM transcripts${filter}` };
}

function chooseTool(tools, text) {
  let best = null, bestScore = 0;
  for (const tool of tools) {
    const fn = tool.function ?? tool;
    const score = overlap(text, `${String(fn.name).replace(/[_-]/g, ' ')} ${fn.description ?? ''}`);
    if (score > bestScore) { best = fn; bestScore = score; }
  }
  return best;
}

export function chatReply(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const last = messages.at(-1);
  const lastText = textOf(last?.content);
  if (/guard/i.test(String(body?.model))) return { content: guardReply(lastText) };
  const format = body?.response_format;
  if (format?.json_schema?.name === 'prompt_shield') return { content: JSON.stringify({ attack: isAttack(lastText) }) };
  const userText = textOf([...messages].reverse().find(message => message.role === 'user')?.content);
  const tools = Array.isArray(body?.tools) ? body.tools : [];
  const lastUser = messages.findLastIndex(message => message.role === 'user');
  const toolResultsSinceUser = messages.slice(lastUser + 1).filter(message => message.role === 'tool');
  if (tools.length && body?.tool_choice !== 'none' && !toolResultsSinceUser.length) {
    const forced = body?.tool_choice?.function?.name;
    const fn = forced ? tools.map(tool => tool.function ?? tool).find(item => item.name === forced) : chooseTool(tools, userText);
    if (fn) {
      const id = `call_${createHash('sha256').update(`${fn.name}:${userText}`).digest('hex').slice(0, 24)}`;
      return { tool_calls: [{ id, type: 'function', function: { name: fn.name, arguments: JSON.stringify(valueFor(fn.parameters ?? {}, userText)) } }] };
    }
  }
  const grounding = toolResultsSinceUser.map(message => textOf(message.content)).join('\n')
    || messages.filter(message => message.role === 'system').map(message => textOf(message.content)).join('\n');
  const properties = format?.json_schema?.schema?.properties;
  if (properties?.answerable && properties?.sql) return { content: JSON.stringify(sqlAnswer(userText)) };
  // Forced tool calls put the instruction last, so earlier turns carry the IDs the arguments need.
  const earlier = messages.map(message => textOf(message.content)).join('\n');
  if (format?.type === 'json_schema') return { content: JSON.stringify(valueFor(format.json_schema?.schema ?? {}, `${userText}\n${grounding}\n${earlier}`)) };
  if (format?.type === 'json_object') return { content: JSON.stringify({ answer: userText.slice(0, 200) }) };
  const sum = arithmetic(userText);
  if (sum !== null && !toolResultsSinceUser.length) return { content: sum };
  const answer = grounding ? `${grounding.trim().slice(0, 1200)}` : `Answer: ${userText.trim().slice(0, 400)}`;
  return { content: answer };
}

const usage = (prompt, completion) => {
  const promptTokens = Math.ceil(prompt.length / 4), completionTokens = Math.ceil(completion.length / 4);
  return { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens };
};

export function createModelStub() {
  const counts = { chat: 0, embeddings: 0 };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { body = null; }
    const reply = (status, payload) => { const text = JSON.stringify(payload); res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) }).end(text); };
    if (req.method !== 'POST' || !body) return reply(400, { error: { message: 'Expected a JSON POST body.' } });
    if (req.url === '/v1/embeddings') {
      counts.embeddings++;
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      return reply(200, { object: 'list', model: body.model, data: inputs.map((input, index) => ({ object: 'embedding', index, embedding: embed(input) })),
        usage: { prompt_tokens: inputs.join(' ').length, total_tokens: inputs.join(' ').length } });
    }
    if (req.url === '/v1/chat/completions') {
      counts.chat++;
      const message = chatReply(body);
      const prompt = JSON.stringify(body.messages ?? []), completion = message.content ?? JSON.stringify(message.tool_calls ?? []);
      return reply(200, { id: `chatcmpl-${createHash('sha256').update(prompt).digest('hex').slice(0, 20)}`, object: 'chat.completion', created: 0, model: body.model,
        choices: [{ index: 0, finish_reason: message.tool_calls ? 'tool_calls' : 'stop', message: { role: 'assistant', content: message.content ?? null, ...(message.tool_calls ? { tool_calls: message.tool_calls } : {}) } }],
        usage: usage(prompt, completion) });
    }
    reply(404, { error: { message: `Unsupported path ${req.url}` } });
  });
  return {
    counts,
    async start(host = '127.0.0.1') {
      await new Promise((done, fail) => { server.once('error', fail); server.listen(0, host, done); });
      return `http://${host}:${server.address().port}`;
    },
    stop: () => new Promise(done => server.close(done)),
  };
}
