import { closeSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const { clients } = JSON.parse(readFileSync(new URL('./clients.lock.json', import.meta.url)));
const safe = value => typeof value === 'string' && /^[\w@./+ -]{1,110}$/.test(value);
const matches = (id, versions) => Array.isArray(versions) && versions.every(safe) &&
  JSON.stringify([...versions].sort()) === JSON.stringify([...clients[id].versions].sort());
const bounded = (path, size) => {
  const file = openSync(path), data = Buffer.alloc(size + 1);
  let length = 0;
  try {
    for (let read; length <= size && (read = readSync(file, data, length, size + 1 - length, null)) > 0;) length += read;
  } finally { closeSync(file); }
  if (length > size) throw new Error('Client evidence exceeds its size limit');
  return data.toString('utf8', 0, length);
};

export function row(id, outcome, log) {
  const reported = [...log.matchAll(/^version: (.+)\r?$/gm)].map(match => match[1].trim());
  const versions = reported.filter(safe);
  const completed = id === 'ans'
    ? /^arm: completed the lifecycle, each step by the client's own requests:/m
    : /^rehearsal: completed\r?$/m;
  const status = !reported.length && !/^rehearsal: started\r?$/m.test(log) && outcome !== 'success' ? 'not run'
    : outcome === 'success' && matches(id, reported) && completed.test(log) ? 'pass' : 'fail';
  return { id, versions: versions.slice(0, 12), status };
}

export function report(rows, ansible, valid = true) {
  const seen = new Map();
  for (const item of rows) {
    if (!item || !Object.hasOwn(clients, item.id)) { valid = false; continue; }
    const { id, versions, status } = item;
    const result = seen.has(id) || (status === 'pass' && (!matches(id, versions) || (id === 'ans' && !ansible)))
      ? 'fail' : ['pass', 'fail', 'not run'].includes(status) ? status : 'fail';
    seen.set(id, { versions: Array.isArray(versions) ? versions.filter(safe).slice(0, 12) : [], status: result });
  }
  const results = Object.entries(clients).map(([id, pin]) => ({
    id, name: pin.name, what: pin.what, expected: pin.versions, versions: [], status: 'not run', ...seen.get(id),
  }));
  const markdown = ['| Client | Reported version | What was checked | Result |', '|---|---|---|---|',
    ...results.map(r => `| ${r.name} | ${r.versions.join(', ')} | ${r.what} | ${r.status} |`)].join('\n') + '\n';
  return { results, markdown, passed: valid && rows.length === 15 && results.length === 15 && results.every(r => r.status === 'pass') };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, target, input, ...args] = process.argv.slice(2);
  if (command === 'row') {
    if (!Object.hasOwn(clients, target)) throw new Error('Unknown client');
    let log = '';
    try { log = bounded(input, 8 * 1024 * 1024); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    writeFileSync(`${target}.json`, JSON.stringify(row(target, args[0], log)) + '\n');
  } else if (command === 'report') {
    const rows = [];
    let valid = true;
    for (const file of args) {
      try { rows.push(JSON.parse(bounded(file, 4096))); } catch { valid = false; }
    }
    const { results, markdown, passed } = report(rows, target === 'success', valid && input === 'success');
    writeFileSync('client-results.json', JSON.stringify(results, null, 2) + '\n');
    writeFileSync('client-results.md', markdown);
    process.stdout.write(markdown);
    process.exitCode = passed ? 0 : 1;
  } else {
    throw new Error('Choose row or report');
  }
}
