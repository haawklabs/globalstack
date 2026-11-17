import { readFile, realpath, writeFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import parse from 'spdx-expression-parse';

const allowed = new Set(['Apache-2.0', 'MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', '0BSD',
  'Unlicense', 'CC0-1.0', 'BlueOak-1.0.0', 'Python-2.0']);
const reviewedExceptions = new Set(['pkg:npm/spdx-exceptions@2.5.0']);

function permitted(node) {
  if (node.license) return !node.exception && !node.plus && allowed.has(node.license);
  if (node.conjunction === 'and') return permitted(node.left) && permitted(node.right);
  if (node.conjunction === 'or') return permitted(node.left) || permitted(node.right);
  return false;
}

export function dependencyLicenseFailures(report) {
  if (report.bomFormat !== 'CycloneDX' || !Array.isArray(report.components) || !report.components.length) {
    throw new Error('A nonempty CycloneDX dependency inventory is required.');
  }
  const failures = [];
  for (const component of report.components) {
    const identity = component.purl;
    if (typeof identity !== 'string' || !identity.startsWith('pkg:npm/')) throw new Error('Dependency inventory contains an unidentified component.');
    if (reviewedExceptions.has(identity)) continue;
    const licenses = component.licenses;
    const accepted = Array.isArray(licenses) && licenses.length > 0 && licenses.every(entry => {
      const expression = entry.expression ?? entry.license?.id;
      if (typeof expression !== 'string') return false;
      try { return permitted(parse(expression)); } catch { return false; }
    });
    if (!accepted) failures.push({ dependency: identity, reason: 'Missing, unsupported or unapproved license metadata.' });
  }
  return failures;
}

// npm's CycloneDX exporter omits deprecated licenses[] metadata. Recover only
// matching installed-package metadata, retaining it in the inventory artifact.
export async function completeLicenseMetadata(report, readManifest) {
  const copy = structuredClone(report);
  if (!Array.isArray(copy.components)) throw new Error('Missing dependency components.');
  for (const component of copy.components) {
    if (Array.isArray(component.licenses) && component.licenses.length) continue;
    const path = component.properties?.find(item => item.name === 'cdx:npm:package:path')?.value;
    if (typeof path !== 'string') continue;
    const manifest = await readManifest(path);
    const identity = /^pkg:npm\/(.+)@([^@]+)$/.exec(component.purl ?? '');
    if (!identity || manifest.name !== decodeURIComponent(identity[1]) || manifest.version !== decodeURIComponent(identity[2])) {
      throw new Error('Installed package does not match dependency inventory.');
    }
    const expressions = typeof manifest.license === 'string' ? [manifest.license]
      : Array.isArray(manifest.licenses) ? manifest.licenses.map(item => item?.type) : [];
    if (expressions.length && expressions.every(expression => typeof expression === 'string')) {
      component.licenses = expressions.map(expression => ({ expression }));
      component.properties.push({ name: 'globalstack:license-metadata-source', value: 'matching-installed-package' });
    }
  }
  return copy;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const modules = await realpath(resolve('node_modules'));
  const inventory = await completeLicenseMetadata(JSON.parse(await readFile(process.argv[2], 'utf8')), async path => {
    const file = await realpath(resolve(path, 'package.json'));
    if (!file.startsWith(modules + sep)) throw new Error('Dependency metadata must come from installed node_modules.');
    return JSON.parse(await readFile(file, 'utf8'));
  });
  await writeFile(process.argv[2], JSON.stringify(inventory, null, 2) + '\n');
  const failures = dependencyLicenseFailures(inventory);
  for (const failure of failures) console.error(JSON.stringify(failure));
  console.log(`Dependencies requiring license review: ${failures.length}`);
  process.exitCode = failures.length ? 1 : 0;
}
