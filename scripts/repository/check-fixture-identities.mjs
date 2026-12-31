import { readdir, readFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const guid = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const identityKeys = ['tenantId', 'subscriptionId', 'principalId', 'objectId', 'clientId', 'customerId', 'applicationId', 'appId', 'oid', 'tid'];
const keyPattern = new RegExp(`\\\\?"(${identityKeys.join('|')})\\\\?"\\s*:\\s*\\\\?"([^"\\\\]*)`, 'gi');
const segmentPattern = new RegExp(`/(subscriptions|tenants)/(${guid}|[^/?"\\\\\\s]+)`, 'gi');
const emailPattern = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
// The signature, certificate and hash of an async operation URL, and of a shared access signature.
const signedPattern = /[?&](?:c|s|h|t|sig)=[A-Za-z0-9%_+/-]{40,}/g;
const allowedEmailDomains = /@example\.(?:com|org)$/i;

// All-zero GUIDs with a small counter, and repeated-digit GUIDs such as
// 11111111-1111-1111-1111-111111111111 or 22222222-2222-4222-8222-222222222222.
export function isPlaceholderGuid(value) {
  const text = String(value).toLowerCase();
  if (!new RegExp(`^${guid}$`, 'i').test(text)) return false;
  if (/^00000000-0000-0000-0000-0000000[0-9a-f]{5}$/.test(text)) return true;
  const hex = text.replaceAll('-', '');
  const digit = hex[0];
  if (!/\d/.test(digit)) return false;
  return [...hex].every((char, index) => char === digit || (index === 12 && char === '4') || (index === 16 && char === '8'));
}

function isPlaceholderToken(value) {
  const text = safeDecode(String(value)).trim();
  return text === '' || /^<[a-z0-9-]+>$/i.test(text) || /^\{[a-z0-9-]+\}$/i.test(text) || /^\$\{?[a-z0-9_]+\}?$/i.test(text);
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

export function findIdentityProblems(text, file = '<input>') {
  const problems = [];
  for (const match of text.matchAll(keyPattern)) {
    const [, key, value] = match;
    if (isPlaceholderToken(value) || isPlaceholderGuid(value)) continue;
    if (!new RegExp(guid).test(value) && !/^[0-9a-f-]{16,}$/i.test(value)) continue;
    problems.push(`${file}:${lineOf(text, match.index)}: ${key} is not a placeholder`);
  }
  for (const match of text.matchAll(segmentPattern)) {
    const [, kind, value] = match;
    const decoded = safeDecode(value);
    if (isPlaceholderGuid(decoded) || isPlaceholderToken(decoded)) continue;
    if (!new RegExp(`^${guid}$`).test(decoded)) continue;
    problems.push(`${file}:${lineOf(text, match.index)}: /${kind}/ segment is not a placeholder`);
  }
  for (const match of text.matchAll(emailPattern)) {
    if (allowedEmailDomains.test(match[0])) continue;
    problems.push(`${file}:${lineOf(text, match.index)}: email address outside example.com or example.org`);
  }
  for (const match of text.matchAll(signedPattern)) problems.push(`${file}:${lineOf(text, match.index)}: signed URL is not redacted`);
  return problems;
}

async function jsonFiles(dir) {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await jsonFiles(path));
    else if (entry.isFile() && entry.name.endsWith('.json')) files.push(path);
  }
  return files;
}

export async function checkFixtureIdentities(root = process.cwd(), dirs = ['fixtures', 'gcp/fixtures']) {
  const problems = [];
  let checked = 0;
  for (const dir of dirs) {
    const files = await jsonFiles(resolve(root, dir)).catch(error => (error.code === 'ENOENT' ? [] : Promise.reject(error)));
    checked += files.length;
    for (const file of files) {
      problems.push(...findIdentityProblems(await readFile(file, 'utf8'), relative(root, file)));
    }
  }
  // A wrong root would otherwise pass without reading anything.
  if (!checked) throw new Error(`No fixture files found under ${root} (checked: ${dirs.join(', ')}).`);
  return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const problems = await checkFixtureIdentities(process.argv[2] ?? process.cwd());
  if (problems.length) {
    console.error(problems.join('\n'));
    console.error(`${problems.length} fixture identity problem(s). Replace real identifiers with placeholders before committing.`);
    process.exit(1);
  }
  console.log('Fixture identity check passed.');
}
