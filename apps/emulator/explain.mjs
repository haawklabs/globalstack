import { text } from 'node:stream/consumers';
import { stripVTControlCharacters } from 'node:util';
import { errorCatalog } from '../../packages/core/src/error-catalog.mjs';

const known = code => Object.hasOwn(errorCatalog(), code);
// These only say that something inside them failed.
const wrappers = new Set(['DeploymentFailed', 'InvalidTemplateDeployment', 'ResourceDeploymentFailure']);
const maxDepth = 100;

/** The JSON object in a text as { before, value }, also when other text surrounds it, or null. */
function jsonIn(input) {
  const end = input.lastIndexOf('}') + 1;
  // Warnings before the error may hold braces of their own.
  for (let start = input.indexOf('{'), tries = 0; start >= 0 && start < end && tries < 50; start = input.indexOf('{', start + 1), tries += 1) {
    try { return { before: input.slice(0, start), value: JSON.parse(input.slice(start, end)) }; } catch { /* try the next brace */ }
  }
  return null;
}

/** The codes from the outermost to each innermost error in a JSON value. Azure also nests errors as JSON inside a message. */
function* pathsIn(value, outer = [], depth = 0) {
  if (typeof value === 'string') value = jsonIn(value)?.value;
  if (value === null || typeof value !== 'object' || depth > maxDepth) return;
  const code = Object.entries(value).find(([key, child]) => /^(error)?code$/i.test(key) && /^[a-z]\w+$/i.test(child))?.[1];
  const path = code ? [...outer, code] : outer;
  let nested = false;
  for (const child of Object.values(value)) for (const found of pathsIn(child, path, depth + 1)) { nested = true; yield found; }
  if (code && !nested) yield path;
}

/** Codes where clients print them: `Code: X`, `Code="X"`, `<Code>X</Code>`, `with error: X:`, and `(X) message`, `X: message` or `X - message` when X is known. */
function labelled(input) {
  const found = [];
  for (const [match, code, plain] of input.matchAll(/(?<!status[ _-]?)code["'\\]*[ \t]*[:=>][ \t]*["'\\]*([a-z]\w+)(?=["'\\;,)<]|[ \t]*$|[ \t]+\w+[ \t]*[:=])|(?:with error:|(?<=^|:))[ \t]*\(?([A-Z]\w+)(?=\)[ \t]|[ \t]*:|[ \t]+-[ \t])/gim)) {
    // After these two labels a word is a code even when the catalog does not have it.
    const sure = /^(?:code=["']|with error:)/i.test(match) && /^[A-Z]/.test(code ?? plain);
    if (sure || known(code ?? plain) || /^[A-Z][a-z]+[A-Z]/.test(code)) found.push(code ?? plain);
  }
  return found;
}

function pathsOf(input) {
  const json = jsonIn(input), paths = json ? [...pathsIn(json.value)] : [];
  if (paths.length) {
    // An error of its own may come before this one.
    const earlier = jsonIn(json.before) ? pathsOf(json.before) : [];
    return earlier.length ? [...earlier, ...paths] : paths.map(path => [...labelled(json.before), ...path]);
  }
  // The Azure CLI prints the outer error first and what is inside it below such a line.
  const parts = input.split(/^(?:exception details|inner errors?):/im), inner = labelled(parts.at(-1)), outer = labelled(parts.slice(0, -1).join('\n'));
  return inner.length ? inner.map(code => [...outer, code]) : outer.map(code => [code]);
}

/** The known codes a text is about, each once, and the innermost codes the catalog does not have. */
export function codesOf(input) {
  const codes = Object.keys(errorCatalog()), word = input.trim().replace(/:$/, '').toLowerCase();
  const exact = codes.find(code => code.toLowerCase() === word);
  if (exact) return { found: [exact], unknown: [] };
  const paths = pathsOf(input), unknown = paths.map(path => path.at(-1)).filter(code => !known(code));
  let found = paths.map(path => path.findLast(code => known(code) && !wrappers.has(code)) ?? path.findLast(known)).filter(Boolean);
  if (found.some(code => !wrappers.has(code))) found = found.filter(code => !wrappers.has(code));
  if (!paths.length) {
    // Without a label, only words such as ResourceNotFound are taken for codes, not "Conflict", and no names in source code.
    found = (input.match(/(?<!\b(?:new|class|extends) )\b[A-Z][a-z]+[A-Z]\w+\b(?!\()/g) ?? []).filter(known);
    if (!found.length) found = codes.filter(code => errorCatalog()[code].message && new RegExp(errorCatalog()[code].message).test(input)).slice(0, 1);
  }
  return { found: [...new Set(found)], unknown: [...new Set(unknown)] };
}

function entryText(code) {
  const { cause, fix, local, emulatorOnly, unconfirmed, docs } = errorCatalog()[code];
  return [code, '', `Cause: ${cause}`, `Fix:   ${fix}`,
    ...(local ? [`In GlobalStack: ${local}`] : []),
    ...(emulatorOnly ? ['Only GlobalStack answers with this code. Azure does not.'] : []),
    ...(unconfirmed ? ['Not confirmed by a Microsoft page or a recorded Azure answer.'] : []),
    ...(docs ? [`See:   ${docs}`] : []), ''].join('\n');
}

/** Prints the cause and fix of the errors in `words`, or in standard input when there are none. */
export async function explain(words, { stdout, stderr, stdin = process.stdin }) {
  if (!words.length && stdin.isTTY) {
    stderr.write('Pass an error code or message, for example "globalstack explain ResourceNotFound", or pipe an error into the command.\n');
    return 2;
  }
  const { found, unknown } = codesOf(stripVTControlCharacters(words.length ? words.join(' ') : await text(stdin)));
  if (!found.length) {
    stderr.write(`The error catalog has no entry for ${unknown.length ? unknown.join(', ') : 'this text'}.\n`);
    return 1;
  }
  stdout.write(found.map(entryText).join('\n'));
  if (unknown.length) stdout.write(`\nThe error also names ${unknown.join(', ')}, which the catalog does not have.\n`);
  return 0;
}
