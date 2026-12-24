// dependency-review-action v5 matches license exclusions by package name alone.
// Limit the reviewed BSD + Go patent grant to the four SDK fixture dependencies.
const pins = new Map([
  ['golang.org/x/crypto', '0.62.0'],
  ['golang.org/x/net', '0.65.0'],
  ['golang.org/x/sync', '0.25.0'],
  ['golang.org/x/sys', '0.51.0'],
]);
const grant = 'BSD-3-Clause AND LicenseRef-scancode-google-patent-license-golang';
// GitHub classified this release as nonstandard. The Maven Central POM and
// all 526 Java source headers identify MIT. Recheck before any version change.
const javaPackage = 'pkg:maven/com.azure.resourcemanager/azure-resourcemanager-resources';
const changes = JSON.parse(process.env.REVIEW_CHANGES);
if (!Array.isArray(changes)) throw new Error('Expected the dependency review change list');
for (const change of changes) {
  if (change.change_type === 'removed') continue;
  const url = change.package_url || '';
  const identity = decodeURIComponent(url.split(/[@?#]/)[0]).toLowerCase();
  if (identity === javaPackage) {
    if (change.manifest !== 'scripts/e2e/second-container/java/pom.xml' ||
        url !== `${javaPackage}@2.56.2` || change.version !== '2.56.2' ||
        !['LicenseRef-bad-non-standard', 'MIT'].includes(change.license)) {
      throw new Error('Azure Java resource manager license exception requires review');
    }
    continue;
  }
  const name = identity.replace(/^pkg:golang\//, '');
  const pin = pins.get(name);
  if (!pin) continue;
  // GitHub reports x/sync 0.25.0 as plain BSD-3-Clause, already allowed by policy.
  const plainBSD = name === 'golang.org/x/sync' && change.license === 'BSD-3-Clause';
  if (change.manifest !== 'scripts/e2e/second-container/go/go.mod' ||
      url !== `pkg:golang/${name}@${pin}` || change.version !== pin || (change.license !== grant && !plainBSD)) {
    throw new Error(`Go license exception requires review for ${name}`);
  }
}
