// dependency-review-action v5 matches license exclusions by package name alone.
// Each exception here belongs to a test client or to the optional CPU training, which are not distributed, and covers one version and license in the named manifests.
const clients = 'scripts/e2e/second-container/', training = 'integrations/inspect/training/requirements-cpu.txt';
const goGrant = 'BSD-3-Clause AND LicenseRef-scancode-google-patent-license-golang';
const reviewed = [
  ['golang.org/x/crypto', 'golang', '0.62.0', 'go/go.mod', goGrant],
  ['golang.org/x/net', 'golang', '0.65.0', 'go/go.mod', goGrant],
  // GitHub reports this release as plain BSD-3-Clause, already allowed by policy.
  ['golang.org/x/sync', 'golang', '0.25.0', 'go/go.mod', goGrant, 'BSD-3-Clause'],
  ['golang.org/x/sys', 'golang', '0.51.0', 'go/go.mod', goGrant],
  // GitHub classified this release as nonstandard. The Maven Central POM and
  // all 526 Java source headers identify MIT. Recheck before any version change.
  ['com.azure.resourcemanager/azure-resourcemanager-resources', 'maven', '2.56.2', 'java/pom.xml', 'LicenseRef-bad-non-standard', 'MIT'],
  ['ansible-core', 'pypi', '2.21.6', 'ansible-requirements.txt', 'GPL-3.0-or-later'],
  ['certifi', 'pypi', '2026.11.20', ['ansible-requirements.txt', 'python/requirements.txt'], 'MPL-2.0'],
  ['tqdm', 'pypi', '4.70.2', ['ansible-requirements.txt', training], 'MPL-2.0 AND MIT'],
  ['regex', 'pypi', '2026.12.32', training, 'Apache-2.0 AND CNRI-Python'],
  ['torch', 'pypi', '2.16.0+cpu', training, 'Apache-2.0 AND Apache-2.0 WITH LLVM-exception AND BSD-2-Clause AND BSD-3-Clause AND BSL-1.0 AND ISC AND MIT AND Zlib'],
  // Declares BSD-3-Clause. The scanner also found its note that generated code belongs to the owner of the input.
  ['protobuf', 'pypi', '6.33.6', 'projects/pulumi-python/requirements.txt', 'BSD-3-Clause AND LicenseRef-scancode-protobuf'],
  // These two declare PSF-2.0 and MIT. GitHub reports every license that its scanner found in the files.
  ['aiohappyeyeballs', 'pypi', '2.7.1', 'ansible-requirements.txt', '0BSD AND BSD-3-Clause AND GPL-1.0-or-later AND PSF-2.0 AND Python-2.0'],
  ['azure-monitor-opentelemetry', 'pypi', '1.8.2', 'ansible-requirements.txt', 'Apache-2.0 AND LGPL-2.1-or-later AND MIT'],
];

const plain = text => text.toLowerCase().replace(/[-_.]+/g, '-');
const changes = JSON.parse(process.env.REVIEW_CHANGES);
if (!Array.isArray(changes)) throw new Error('Expected the dependency review change list');
for (const change of changes) {
  if (change.change_type === 'removed') continue;
  // A change that names a reviewed package in any spelling or ecosystem has to be the reviewed entry itself.
  const identity = decodeURIComponent(String(change.package_url ?? '').split(/[?#]/)[0]);
  if (identity.includes('%')) throw new Error('A package URL is encoded more than once');
  const named = plain(`${change.name ?? ''} ${identity}`);
  for (const [name, type, version, manifest, ...licenses] of reviewed) {
    const word = plain(type === 'golang' ? name : name.split('/').at(-1));
    if (!new RegExp(`(?<![a-z0-9-])${word}(?![a-z0-9-])`).test(named)) continue;
    if (change.package_url !== `pkg:${type}/${name}@${encodeURIComponent(version)}` || change.version !== version ||
        ![manifest].flat().some(file => change.manifest === (file === training ? file : clients + file)) || !licenses.includes(change.license)) {
      throw new Error(`The license exception requires review for ${name}`);
    }
  }
}
