import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

// As a test reporter this lists each test file that ran.
export default async function* (events) {
  for await (const { type, data } of events) {
    if (type === 'test:summary' && data.file) yield `${basename(data.file)}\n`;
  }
}

// As a command it fails unless the lists of all shards name every test file once.
if (process.argv[1] === import.meta.filename) {
  const [tests, lists] = process.argv.slice(2);
  const expected = new Set(readdirSync(tests).filter(name => name.endsWith('.test.mjs')));
  const runs = new Map([...expected].map(name => [name, 0]));
  for (const list of readdirSync(lists).filter(name => /^files-\d+\.txt$/.test(name))) {
    for (const name of readFileSync(join(lists, list), 'utf8').split('\n').filter(Boolean)) runs.set(name, (runs.get(name) ?? 0) + 1);
  }
  const wrong = [...runs].filter(([name, count]) => count !== 1 || !expected.has(name));
  for (const [name, count] of wrong) console.error(`${name} ran ${count} times, expected ${Number(expected.has(name))}`);
  if (wrong.length || !expected.size) process.exit(1);
  console.log(`All ${expected.size} test files ran once`);
}
