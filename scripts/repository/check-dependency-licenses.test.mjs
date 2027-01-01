import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { dependencyLicenseFailures, completeLicenseMetadata } from './check-dependency-licenses.mjs';
const component = expression => ({ purl: 'pkg:npm/fixture@1.0.0', licenses: [{ expression }] });
const report = (...components) => ({ bomFormat: 'CycloneDX', components });

test('approved SPDX choices and combined approved obligations pass', () => {
  for (const expression of ['MIT', 'Apache-2.0', '(MIT OR GPL-3.0-only)', '(MIT AND BSD-3-Clause)']) {
    assert.deepEqual(dependencyLicenseFailures(report(component(expression))), []);
  }
});

test('unknown, missing, malformed and unapproved obligations require review', () => {
  for (const entry of [component('GPL-3.0-only'), component('MIT AND GPL-3.0-only'), component('not a license'),
    component('GPL-2.0-only WITH Classpath-exception-2.0'), { purl: 'pkg:npm/fixture@1.0.0' },
    { purl: 'pkg:npm/fixture@1.0.0', licenses: [] }]) {
    assert.equal(dependencyLicenseFailures(report(entry)).length, 1);
  }
  assert.throws(() => dependencyLicenseFailures(report()));
  assert.throws(() => dependencyLicenseFailures({ components: [component('MIT')] }));
  assert.throws(() => dependencyLicenseFailures(report({ licenses: [{ expression: 'MIT' }] })));
});

test('the reviewed attribution exception applies only to the exact package version', () => {
  assert.deepEqual(dependencyLicenseFailures(report({ purl: 'pkg:npm/spdx-exceptions@2.5.0' })), []);
  assert.equal(dependencyLicenseFailures(report({ purl: 'pkg:npm/spdx-exceptions@2.5.1' })).length, 1);
  assert.equal(dependencyLicenseFailures(report({ purl: 'pkg:npm/other@2.5.0' })).length, 1);
});


test('legacy metadata is retained only when the installed package identity matches', async () => {
  const original = report({ purl: 'pkg:npm/fixture@1.0.0', properties: [{ name: 'cdx:npm:package:path', value: 'node_modules/fixture' }] });
  const normalized = await completeLicenseMetadata(original, async path => {
    assert.equal(path, 'node_modules/fixture');
    return { name: 'fixture', version: '1.0.0', licenses: [{ type: 'MIT' }] };
  });
  assert.deepEqual(dependencyLicenseFailures(normalized), []);
  assert.equal(original.components[0].licenses, undefined);
  await assert.rejects(completeLicenseMetadata(original, async () => ({ name: 'other', version: '1.0.0', license: 'MIT' })));
  const denied = await completeLicenseMetadata(original, async () => ({ name: 'fixture', version: '1.0.0', licenses: [{ type: 'GPL-3.0-only' }] }));
  assert.equal(dependencyLicenseFailures(denied).length, 1);
});

test('no production dependency has an install script', () => {
  const { packages } = JSON.parse(readFileSync(new URL('../../package-lock.json', import.meta.url), 'utf8'));
  const production = Object.entries(packages).filter(([path, entry]) => path.startsWith('node_modules/') && !entry.dev);
  assert.ok(production.length > 0);
  assert.deepEqual(production.filter(([, entry]) => entry.hasInstallScript).map(([path]) => path), []);
});
