import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { findDeniedContent } from './published-content.mjs';

const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);
const problems = [];
for (const file of files) {
  for (const finding of findDeniedContent(file)) problems.push(`${file}: path contains a ${finding.kind}`);
  let data;
  try { data = await readFile(file); } catch { continue; }
  if (data.subarray(0, 8000).includes(0)) continue;
  const text = data.toString('utf8');
  for (const finding of findDeniedContent(text)) {
    const line = text.slice(0, finding.index).split('\n').length;
    problems.push(`${file}:${line}: ${finding.kind}`);
  }
}
if (problems.length) {
  console.error(problems.slice(0, 50).join('\n'));
  console.error(`${problems.length} published-content problem(s). Remove the term; the check does not print it.`);
  process.exit(1);
}
console.log(`Checked ${files.length} tracked files for published-content problems.`);
