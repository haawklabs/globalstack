import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('./check-client-license-exceptions.mjs', import.meta.url));
function run(changes) {
  return spawnSync(process.execPath, [script], { env: { REVIEW_CHANGES: JSON.stringify(changes) }, encoding: 'utf8' });
}
const check = changes => run(changes).status;

test('Go license exceptions apply only to the reviewed versions and fixture', () => {
  for (const [name, version] of Object.entries({ crypto: '0.62.0', net: '0.65.0', sync: '0.25.0', sys: '0.51.0' })) {
    const entry = {
      change_type: 'added', manifest: 'scripts/e2e/second-container/go/go.mod',
      package_url: `pkg:golang/golang.org/x/${name}@${version}`, version,
      license: 'BSD-3-Clause AND LicenseRef-scancode-google-patent-license-golang',
    };
    assert.equal(check([entry]), 0);
    const bsd = { ...entry, license: 'BSD-3-Clause' };
    assert.equal(check([bsd]), name === 'sync' ? 0 : 1);
    assert.equal(check([{ ...bsd, manifest: 'go.mod' }]), 1);
    assert.equal(check([{ ...bsd, version: '0.22.0' }]), 1);
    const update = { ...entry, version: '1.0.0', package_url: entry.package_url.replace(version, '1.0.0') };
    assert.equal(check([entry, update]), 1);
    assert.equal(check([{ ...entry, manifest: 'go.mod' }]), 1);
    assert.equal(check([{ ...entry, license: 'unknown' }]), 1);
    assert.equal(check([{ ...update, change_type: 'removed' }]), 0);
  }
  assert.equal(check([]), 0);
  assert.equal(check(null), 1);
});

test('Azure Java exception covers only the reviewed Maven artifact and test manifest', () => {
  const entry = {
    change_type: 'added', manifest: 'scripts/e2e/second-container/java/pom.xml',
    package_url: 'pkg:maven/com.azure.resourcemanager/azure-resourcemanager-resources@2.56.2',
    version: '2.56.2', license: 'LicenseRef-bad-non-standard',
  };
  assert.equal(check([entry]), 0);
  assert.equal(check([{ ...entry, license: 'MIT' }]), 0);
  for (const change of [
    { manifest: 'pom.xml' },
    { version: '2.56.3', package_url: entry.package_url.replace('2.56.2', '2.56.3') },
    { package_url: 'pkg:maven%2Fcom.azure.resourcemanager/azure-resourcemanager-resources@2.56.2' },
    { license: 'unknown' },
  ]) {
    assert.equal(check([entry, { ...entry, ...change }]), 1);
  }
});

const training = 'integrations/inspect/training/requirements-cpu.txt';
const trainingLicenses = {
  'regex@2026.12.32': 'Apache-2.0 AND CNRI-Python',
  'torch@2.16.0%2Bcpu': 'Apache-2.0 AND Apache-2.0 WITH LLVM-exception AND BSD-2-Clause AND BSD-3-Clause AND BSL-1.0 AND ISC AND MIT AND Zlib',
};

test('training exceptions apply only to the reviewed versions, licenses and manifest', () => {
  for (const [pin, license] of Object.entries(trainingLicenses)) {
    const [name, version] = pin.split('@');
    const entry = { change_type: 'added', manifest: training, package_url: `pkg:pypi/${pin}`, name, ecosystem: 'pip', version: decodeURIComponent(version), license };
    assert.equal(check([entry]), 0, pin);
    for (const change of [
      { manifest: 'requirements.txt' },
      { manifest: 'scripts/e2e/second-container/ansible-requirements.txt' },
      { manifest: `scripts/e2e/second-container/${training}` },
      { version: '99.0.0', package_url: `pkg:pypi/${name}@99.0.0` },
      { license: 'unknown' },
      { package_url: `pkg:npm/${pin}`, ecosystem: 'npm' },
    ]) assert.equal(check([entry, { ...entry, ...change }]), 1, `${pin} ${JSON.stringify(change)}`);
  }
});

test('the protobuf exception applies only to the Pulumi test project', () => {
  const entry = { change_type: 'added', manifest: 'scripts/e2e/second-container/projects/pulumi-python/requirements.txt',
    package_url: 'pkg:pypi/protobuf@6.33.6', name: 'protobuf', ecosystem: 'pip', version: '6.33.6', license: 'BSD-3-Clause AND LicenseRef-scancode-protobuf' };
  assert.equal(check([entry]), 0);
  for (const change of [
    { manifest: 'scripts/e2e/second-container/ansible-requirements.txt' },
    { manifest: 'scripts/e2e/second-container/python/requirements.txt' },
    { manifest: 'requirements.txt' },
    { version: '6.33.7', package_url: 'pkg:pypi/protobuf@6.33.7' },
    { license: 'unknown' },
    { package_url: 'pkg:npm/protobuf@6.33.6', ecosystem: 'npm' },
  ]) assert.equal(check([{ ...entry, ...change }]), 1, JSON.stringify(change));
});

test('Ansible client exceptions apply only to the reviewed packages, licenses and manifest', () => {
  const licenses = {
    'ansible-core@2.21.6': 'GPL-3.0-or-later',
    'certifi@2026.11.20': 'MPL-2.0',
    'tqdm@4.70.2': 'MPL-2.0 AND MIT',
    'aiohappyeyeballs@2.7.1': '0BSD AND BSD-3-Clause AND GPL-1.0-or-later AND PSF-2.0 AND Python-2.0',
    'azure-monitor-opentelemetry@1.8.2': 'Apache-2.0 AND LGPL-2.1-or-later AND MIT',
  };
  const java = { change_type: 'added', manifest: 'scripts/e2e/second-container/java/pom.xml', version: '2.56.2', license: 'MIT',
    package_url: 'pkg:maven/com.azure.resourcemanager/azure-resourcemanager-resources@2.56.2' };
  assert.equal(check([java, { ...java, name: 'certifi' }]), 1);
  assert.equal(check([{ ...java, name: 'other', package_url: 'pkg:npm/%40scope/other@1.0.0?label=100%25' }]), 0);
  for (const identity of ['certifi@1.0.0', '%2563ertifi@1.0.0', '%certifi@1.0.0']) {
    const refused = run([{ ...java, package_url: `pkg:pypi/${identity}?label=private-value` }]);
    assert.equal(refused.status, 1);
    assert.doesNotMatch(refused.stdout + refused.stderr, /private-value/);
  }
  // Other packages with such a word in their name are not meant.
  assert.equal(check(['azure-monitor-opentelemetry-exporter', 'types-tqdm', 'ansible-core-tools'].map(name => ({ ...java, name, package_url: `pkg:pypi/${name}@1.0.0` }))), 0);
  const workflow = readFileSync(new URL('../../.github/workflows/security.yml', import.meta.url), 'utf8');
  assert.deepEqual([...workflow.matchAll(/pkg:pypi\/([^\s,]+)/g)].map(([, name]) => name).sort(), [...Object.keys(licenses), ...Object.keys(trainingLicenses), 'protobuf@6.33.6'].sort());
  for (const [pin, license] of Object.entries(licenses)) {
    const [name, version] = pin.split('@');
    const entry = { change_type: 'added', manifest: 'scripts/e2e/second-container/ansible-requirements.txt', package_url: `pkg:pypi/${pin}`, name, ecosystem: 'pip', version, license };
    assert.equal(check([entry]), 0, pin);
    // The Python client uses certifi too. No other exception extends to it.
    const python = { ...entry, manifest: 'scripts/e2e/second-container/python/requirements.txt' };
    assert.equal(check([python]), name === 'certifi' ? 0 : 1, pin);
    // The CPU training uses tqdm too.
    assert.equal(check([{ ...entry, manifest: training }]), name === 'tqdm' ? 0 : 1, pin);
    assert.equal(check([{ ...python, license: 'unknown' }]), 1);
    assert.equal(check([{ ...python, version: '99.0.0', package_url: `pkg:pypi/${name}@99.0.0` }]), 1);
    for (const change of [
      { manifest: 'requirements.txt' },
      { version: '99.0.0', package_url: `pkg:pypi/${name}@99.0.0` },
      { license: 'unknown' },
      { package_url: `pkg:pypi/${name.toUpperCase().replaceAll('-', '_')}@${version}` },
      { package_url: `pkg:/pypi/${pin}` },
      { package_url: `pkg://pypi/${pin}` },
      { package_url: `pkg:pypi%2F${pin}`, name: undefined },
      { package_url: null },
      { package_url: null, name: name.toUpperCase().replaceAll('-', '.') },
      { package_url: `pkg:npm/${pin}`, ecosystem: 'npm' },
      ...[`${name}%40${version}`, `${name}%2540${version}`, `%25%36%33${name.slice(1)}@${version}`, `%${name}@${version}`, `${name}/@${version}`, `${name}?a=1@${version}`, `${name}`].map(end => ({ name: undefined, package_url: `pkg:pypi/${end}` })),
      { name: undefined, package_url: `pkg:npm/@scope/${pin}` },
    ]) {
      assert.equal(check([entry, { ...entry, ...change }]), 1, `${pin} ${JSON.stringify(change)}`);
    }
    assert.equal(check([{ ...entry, version: '99.0.0', change_type: 'removed' }]), 0);
  }
});
