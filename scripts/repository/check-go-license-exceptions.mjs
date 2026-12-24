// dependency-review-action v5 matches license exclusions by package name alone.
// Limit the reviewed BSD + Go patent grant to the four SDK fixture dependencies.
const pins = new Map([
  ['golang.org/x/crypto', '0.55.0'],
  ['golang.org/x/net', '0.58.0'],
  ['golang.org/x/sync', '0.22.0'],
  ['golang.org/x/sys', '0.47.0'],
]);
const grant = 'BSD-3-Clause AND LicenseRef-scancode-google-patent-license-golang';
const changes = JSON.parse(process.env.REVIEW_CHANGES);
if (!Array.isArray(changes)) throw new Error('Expected the dependency review change list');
for (const change of changes) {
  if (change.change_type === 'removed') continue;
  const url = change.package_url || '';
  const name = decodeURIComponent(url.split(/[@?#]/)[0]).toLowerCase().replace(/^pkg:golang\//, '');
  const pin = pins.get(name);
  if (!pin) continue;
  if (change.manifest !== 'scripts/e2e/second-container/go/go.mod' ||
      url !== `pkg:golang/${name}@${pin}` || change.version !== pin || change.license !== grant) {
    throw new Error(`Go license exception requires review for ${name}`);
  }
}
