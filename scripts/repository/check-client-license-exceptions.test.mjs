import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('./check-client-license-exceptions.mjs', import.meta.url));
function check(changes) {
  return spawnSync(process.execPath, [script], { env: { REVIEW_CHANGES: JSON.stringify(changes) } }).status;
}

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
