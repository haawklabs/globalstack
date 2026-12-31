import { countTokens } from './openai-tokens.mjs';

const list = value => Array.isArray(value) ? value : [];
const shownDeltas = /^response\.(output_text|refusal|function_call_arguments|custom_tool_call_input)\.delta$/;

/**
 * Counts the tokens of a real answer: its own usage, or else the text and tool calls it shows. A stream is read event by event
 * and never held. Nothing here throws on malformed data, because the answer is passed on whatever this finds.
 */
export class AnswerTokens {
  constructor(encoding, { maxEvent = 16 * 1024 ** 2, maxText = 4096 } = {}) {
    Object.assign(this, { encoding, maxEvent, maxText, decoder: new TextDecoder(), line: '', data: [], held: 0, skipping: false, texts: new Map(), textSize: 0, counted: 0 });
  }

  /** Reads the next bytes of an event stream. An event longer than `maxEvent` is left out. */
  write(chunk) {
    for (const [index, part] of this.decoder.decode(chunk, { stream: true }).split('\n').entries()) {
      if (index) this.endLine();
      this.held += part.length; this.line += part;
      // Two characters are enough to see where a line and the event end.
      if (this.held > this.maxEvent) { this.skipping = true; this.data = []; this.line = this.line.slice(0, 2); }
    }
  }

  endLine() {
    const line = this.line.replace(/\r$/, '');
    this.line = '';
    if (line) { if (!this.skipping && line.startsWith('data:')) this.data.push(line.slice(5)); return; }
    if (this.data.length) this.readWhole(this.data.join('\n'));
    this.data = []; this.held = 0; this.skipping = false;
  }

  /** Reads one JSON document: a whole answer or one event. */
  readWhole(text) { try { this.read(JSON.parse(text)); } catch { /* not an answer that can be counted */ } }

  read(document) {
    const usage = document?.usage ?? document?.response?.usage;
    const amount = (...names) => names.map(name => usage?.[name]).find(value => Number.isSafeInteger(value) && value >= 0);
    this.generated = amount('completion_tokens', 'output_tokens') ?? this.generated;
    this.prompt = amount('prompt_tokens', 'input_tokens') ?? this.prompt;
    if (shownDeltas.test(document?.type)) this.add(`${document.output_index}/${document.content_index}`, document.delta);
    if (document?.type === 'response.output_item.added') this.add(`${document.output_index}/undefined`, document.item?.name);
    for (const [index, item] of list(document?.output).entries()) {
      for (const text of [item?.name, item?.arguments, item?.input]) this.add(index, text);
      for (const part of item?.type === 'message' ? list(item.content) : []) { this.add(index, part?.text); this.add(index, part?.refusal); }
    }
    for (const choice of list(document?.choices)) {
      const message = choice?.delta ?? choice?.message;
      for (const kind of ['content', 'refusal']) this.add(`${choice?.index}/${kind}`, message?.[kind]);
      for (const [position, call] of [...list(message?.tool_calls), { function: message?.function_call }].entries()) {
        const { name, arguments: args, input } = call?.function ?? call?.custom ?? {};
        for (const text of [name, args, input]) this.add(`${choice?.index}/call/${call?.index ?? position}`, text);
      }
    }
  }

  // The pieces of a text are joined before they are counted, up to `maxText` characters of all texts together.
  add(key, text) {
    if (typeof text !== 'string' || !text || this.generated !== undefined) return;
    this.texts.set(key, (this.texts.get(key) ?? '') + text);
    this.textSize += text.length;
    if (this.textSize > this.maxText) this.countTexts();
  }

  countTexts() {
    for (const text of this.texts.values()) this.counted += countTokens(text, this.encoding);
    this.texts.clear(); this.textSize = 0;
  }

  /** The [generated, prompt] tokens so far. The prompt is undefined when the answer does not give it. */
  total() {
    if (this.generated === undefined) this.countTexts();
    return [this.generated ?? this.counted, this.prompt];
  }
}
