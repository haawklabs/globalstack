import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join, normalize } from 'node:path';
import { startEnvironment } from '../../../apps/emulator/cli.mjs';
import { endpointDefinition } from '../../../apps/emulator/endpoints.mjs';
import { scenarios } from '../../../experiments/production-scenarios/regression/scenarios.mjs';
import { workspaceRoot } from '../../workspace-utils/src/index.mjs';
import { test } from 'node:test';

const root = workspaceRoot(import.meta.url);
const requiredDocs = [
  'docs/WORKSPACE-GUIDE.md',
  'docs/CONFORMANCE-MODEL.md',
  'docs/ARCHITECTURE.md',
  'docs/SERVICE-SCOPE.md',
  'docs/coverage/azure-evidence.md',
  'docs/ARTIFACT-REGISTRY.md',
  'docs/REPO-MAP.md',
];
const generatedDocs = [
  'docs/SERVICE-SCOPE.md',
  'docs/REPO-MAP.md',
  'docs/ARTIFACT-REGISTRY.md',
];

function read(relativePath) {
  return readFile(join(root, relativePath), 'utf8');
}

function exists(relativePath) {
  return existsSync(join(root, relativePath));
}

function execNode(script) {
  return new Promise((resolve, reject) => {
    execFile('node', [script], { cwd: root }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(`${script} failed\n${stdout}${stderr}`));
        return;
      }
      resolve({ stdout, stderr });
    });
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
    `npm install --global ${name}@${version}`,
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
  const floor = scenarioDiskFloor(runner);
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

  try {
    await execNode('scripts/render/render-service-scope.mjs');
    await execNode('scripts/render/render-azure-evidence.mjs');
    await execNode('scripts/render/render-repo-map.mjs');
    await execNode('scripts/render/render-artifact-registry.mjs');

    for (const doc of generatedDocs) {
      const after = await read(doc);
      assert.equal(after, before.get(doc), `${doc} is stale; run npm run docs:nav`);
    }
  } finally {
    for (const [doc, content] of before.entries()) {
      await writeFile(join(root, doc), content);
    }
  }
});
