import assert from 'node:assert/strict';
import { exec, execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join, normalize } from 'node:path';
import { startEnvironment } from '../../../apps/emulator/cli.mjs';
import { endpointDefinition } from '../../../apps/emulator/endpoints.mjs';
import { documentProfiles, scenarios } from '../../../experiments/production-scenarios/regression/scenarios.mjs';
import { documentMinFreeGiB } from '../../../experiments/production-scenarios/document-preflight.mjs';
import { workspaceRoot } from '../../workspace-utils/src/index.mjs';
import { test } from 'node:test';
import { collectSyntaxFiles, runPackageCheck } from '../../workspace-utils/src/package-check.mjs';

const root = workspaceRoot(import.meta.url);
const requiredDocs = [
  'docs/WORKSPACE-GUIDE.md',
  'docs/CONFORMANCE-MODEL.md',
  'docs/ARCHITECTURE.md',
  'docs/SERVICE-SCOPE.md',
  'docs/coverage/azure-evidence.md',
];
const generatedDocs = [
  'docs/coverage/azure-evidence.md',
  'docs/SERVICE-SCOPE.md',
];

function read(relativePath) {
  return readFile(join(root, relativePath), 'utf8');
}

function exists(relativePath) {
  return existsSync(join(root, relativePath));
}

function renderNavigation(cwd, output) {
  return promisify(exec)('npm run docs:nav', {
    cwd, env: { ...process.env, GLOBALSTACK_DOCS_OUTPUT: output },
  });
}

function docsPathFromCodeSpan(value) {
  if (!value.startsWith('docs/')) return null;
  const normalized = normalize(value);
  if (normalized.startsWith('..')) return null;
  return normalized;
}

test('root README links directly to the docs index, service scope and evidence', async () => {
  const readme = await read('README.md');
  for (const doc of ['docs/README.md', 'docs/SERVICE-SCOPE.md', 'docs/coverage/azure-evidence.md']) {
    assert.ok(readme.includes(`](${doc})`), `README.md should link to ${doc}`);
  }
});

test('README examples match the release, engine requirements and default listeners', async () => {
  const readme = await read('README.md');
  const { name, version, engines } = JSON.parse(await read('package.json'));
  const { port } = endpointDefinition('arm');
  const tls = startEnvironment({ tls: true }, {});
  for (const example of [
    `release ${version}`,
    `Node.js ${engines.node.slice(2)}`,
    `npm ${engines.npm.slice(2)}`,
    `npm install --global --ignore-scripts ${name}@${version}`,
    `git clone --branch v${version}`,
    `127.0.0.1:${port}:${port} ghcr.io/haawklabs/globalstack:${version}`,
    `http://127.0.0.1:${endpointDefinition('portal').port}`,
    `port ${tls.GLOBALSTACK_TLS_PORT}`,
  ]) {
    assert.ok(readme.includes(example), `README.md should include ${example}`);
  }
});

function checkQuickstart(readme) {
  readme = readme.replaceAll('\r\n', '\n');
  const quickstart = readme.split(/^## /m).find(section => section.startsWith('Quickstart\n'));
  assert.ok(quickstart);
  assert.match(quickstart, /^globalstack start$/m);
  assert.match(quickstart, /`globalstack status`/);
  const { port } = endpointDefinition('arm');
  assert.ok(quickstart.split('\n').includes(`curl --fail http://127.0.0.1:${port}/_globalstack/health`));
}

test('README quickstart checks the local management endpoint with LF and CRLF', async () => {
  const lines = (await read('README.md')).split(/\r?\n/);
  checkQuickstart(lines.join('\n'));
  checkQuickstart(lines.join('\r\n'));
});

test('service guide includes loopback and shared IMDS bindings', async () => {
  const guide = await read('docs/services/README.md');
  const imds = guide.split(/^## /m).find(section => section.includes('x-globalstack-imds-caller'));
  assert.ok(imds);
  assert.ok(imds.includes('127.0.0.1'));
  assert.ok(imds.includes(`${endpointDefinition('imds').hostEnv}=0.0.0.0`));
});

test('README warns about the Docker host alongside workload networking instructions', async () => {
  const readme = await read('README.md');
  const workloads = readme.split(/\r?\n\r?\n/).find(text => text.includes('#linux-host-input-policy-for-docker-workloads'));
  assert.ok(workloads);
  assert.match(workloads, /GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1` only on a trusted, disposable host/);
});

function scenarioDiskFloor(runner) {
  const match = runner.match(/\bminFreeGiB\s*=\s*Math\.max\s*\(\s*(\d+)\s*,/);
  assert.ok(match, 'Could not identify the minFreeGiB floor in the scenario runner');
  return match[1];
}

test('disk floor check tolerates formatting and explains an unrecognised calculation', () => {
  assert.equal(scenarioDiskFloor('const minFreeGiB=Math.max(\n  12, requested)'), '12');
  assert.throws(() => scenarioDiskFloor('const minFreeGiB = minimum'), /Could not identify the minFreeGiB floor/);
});

test('scenario summary matches the profiles and disk floor', async () => {
  const readme = await read('README.md');
  const runner = await read('experiments/production-scenarios/regression/run.mjs');
  const applications = new Set(scenarios.map(item => item.script));
  assert.ok(readme.includes(`${scenarios.length} profiles across ${applications.size} applications`));
  // A full run includes the profiles whose queue broker needs more than the base floor.
  const floor = Math.max(Number(scenarioDiskFloor(runner)), ...Object.values(documentProfiles).map(documentMinFreeGiB));
  assert.ok(readme.includes(`at least ${floor} GiB free`));
});

test('scenario setup documents the support licence and managed network policy', async () => {
  const guide = await read('experiments/production-scenarios/README.md');
  assert.match(guide, /GLOBALSTACK_ACCEPT_MICROSOFT_EULA=Y/);
  assert.ok(guide.includes('../../docs/security/network-behaviour.md#linux-host-input-policy-for-docker-workloads'));
});

test('standalone scenarios require Docker workloads and a model server', async () => {
  const guide = await read('experiments/production-scenarios/README.md');
  const standalone = guide.split(/\r?\n\r?\n/).find(paragraph => paragraph.includes('without the gate'));
  assert.ok(standalone);
  assert.match(standalone, /GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1/);
  assert.match(standalone, /GLOBALSTACK_LOCAL_MODELS_URL/);
});

test('docs routing index lists required navigation docs and all routed paths exist', async () => {
  const docsReadme = await read('docs/README.md');
  for (const doc of requiredDocs) {
    const relativeToDocs = doc.replace(/^docs\//, '');
    assert.match(docsReadme, new RegExp(relativeToDocs.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `docs/README.md should reference ${relativeToDocs}`);
  }

  const codeSpans = [...docsReadme.matchAll(/`([^`]+)`/g)].map(match => match[1]);
  const referencedDocs = codeSpans
    .map(docsPathFromCodeSpan)
    .filter(Boolean);
  for (const doc of referencedDocs) {
    assert.ok(exists(doc), `Referenced docs path should exist: ${doc}`);
  }
});

test('expected ADRs exist and are discoverable from the docs routing index', async () => {
  const docsReadme = await read('docs/README.md');
  assert.match(docsReadme, /docs\/decisions\//);

  const expectedAdrs = [
    'docs/decisions/0001-conformance-led-emulation.md',
    'docs/decisions/0002-first-party-support-evidence.md',
    'docs/decisions/0003-captured-failures-can-be-local-passes.md',
    'docs/decisions/0004-parent-state-is-part-of-the-api-contract.md',
  ];
  for (const adr of expectedAdrs) {
    assert.ok(exists(adr), `Expected ADR should exist: ${adr}`);
  }
});

test('generated navigation docs are fresh', async () => {
  const before = new Map();
  for (const doc of generatedDocs) {
    before.set(doc, await read(doc));
  }

  const directory = await mkdtemp(join(tmpdir(), 'navigation-'));
  const output = join(directory, 'docs');
  try {
    await mkdir(join(output, 'coverage'), { recursive: true });
    await renderNavigation(root, output);

    for (const [doc, original] of before) {
      const generated = await readFile(join(directory, doc), 'utf8');
      assert.equal(generated, original, `${doc} is stale; run npm run docs:nav`);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('navigation fails when the docs:evidence command fails', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'navigation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { scripts } = JSON.parse(await read('package.json'));
  await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: {
    'docs:nav': scripts['docs:nav'],
    'docs:scope': 'node --version',
    'docs:evidence': 'node missing-evidence.mjs',
  } }));
  await assert.rejects(renderNavigation(dir, dir), /missing-evidence\.mjs/);
});

test('evidence runs the verifier without npm and exports only successful stdout unchanged', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'evidence-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const path of ['scripts/render', 'scripts/conformance', 'coverage']) {
    await mkdir(join(dir, path), { recursive: true });
  }
  for (const path of ['packages', 'fixtures']) {
    await symlink(join(root, path), join(dir, path), 'junction');
  }
  const renderer = 'scripts/render/render-azure-evidence.mjs';
  await copyFile(join(root, renderer), join(dir, renderer));
  await copyFile(join(root, 'package.json'), join(dir, 'package.json'));
  const verifier = join(dir, 'scripts/conformance/verify-azure-captures.mjs');
  const report = join(dir, 'report.json');
  const env = { ...process.env, PATH: '', GLOBALSTACK_CAPTURE_REPORT_OUTPUT: report };
  const render = () => promisify(execFile)(process.execPath, [renderer, dir], { cwd: dir, env });
  const stdout = '{ "summary": { "matched": 0, "currentCatalogMatches": 0 }, "rows": [] }\n';
  const emit = `import { writeFileSync } from 'node:fs'; writeFileSync(1, ${JSON.stringify(stdout)});`;
  await writeFile(verifier, emit);
  await render();
  assert.equal(await readFile(report, 'utf8'), stdout);

  const page = join(dir, 'coverage/azure-evidence.md');
  await writeFile(page, 'original');
  await writeFile(report, 'previous');
  await writeFile(verifier, `${emit} process.exitCode = 1;`);
  await assert.rejects(render(), { code: 1 });
  assert.equal(await readFile(report, 'utf8'), 'previous');
  assert.equal(await readFile(page, 'utf8'), 'original');
});

test('the emulator build covers every implementation module', async () => {
  const app = join(root, 'apps/emulator');
  const modules = (await readdir(app)).filter(name => /\.[cm]?js$/.test(name));
  assert.deepEqual(await collectSyntaxFiles(app), modules.map(name => join(app, name)).sort());
});

test('workspace builds still reject syntax errors and self imports by file', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'build-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = ['a.mjs', 'b.js', 'c.cjs', 'd.mjs', 'last.mjs'];
  await writeFile(join(dir, 'package.json'), JSON.stringify({ files }));
  for (const file of files) await writeFile(join(dir, file), '');
  await writeFile(join(dir, 'last.mjs'), 'const =');
  await assert.rejects(runPackageCheck(dir, 'build'), /--check .*last\.mjs exited with code 1/);
  await writeFile(join(dir, 'last.mjs'), "import './last.mjs';");
  await assert.rejects(runPackageCheck(dir, 'build'), /last\.mjs imports itself/);
});

test('a later self import cannot hide an earlier syntax error', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'build-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'package.json'), JSON.stringify({ files: ['a.mjs', 'b.mjs'] }));
  await writeFile(join(dir, 'a.mjs'), 'const =');
  await writeFile(join(dir, 'b.mjs'), "import './b.mjs';");
  await assert.rejects(runPackageCheck(dir, 'build'), /--check .*a\.mjs exited with code 1/);
});
