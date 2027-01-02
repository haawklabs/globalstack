// Builds the application images each scenario deploys, from the committed Dockerfiles.
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { bicepImage, insightsCompiler } from '../bicep-check.mjs';
import { documentPostgresImage } from '../document-preflight.mjs';
import { microsoftEulaAccepted } from '../../../packages/azure-data-plane/src/microsoft-eula.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

// The vendor ClamAV database is not redistributable, so the regression scanner carries one
// harmless signature for the standard EICAR test string that scenario 1's detection probe uploads.
export const regressionScannerImage = 'ghcr.io/haawklabs/globalstack/document-scanner:regression';
const eicarSignature = 'Eicar-Test-Signature:0:*:'
  + Buffer.from('X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*').toString('hex') + '\n';

const app = (tag, directory, file = 'Dockerfile', buildArgs = {}) => ({ tag, context: resolve(root, directory), file, buildArgs });

const documentImages = [
  app('ghcr.io/haawklabs/globalstack/document-scanner:local', 'document-app/scanner'),
  { tag: regressionScannerImage, after: 'ghcr.io/haawklabs/globalstack/document-scanner:local', regressionScanner: true },
  app('ghcr.io/haawklabs/globalstack/document-functions:local', 'document-app'),
  app('ghcr.io/haawklabs/globalstack/document-ingress:local', 'document-app', 'Dockerfile.ingress'),
];

export const scenarioImages = {
  'full-application': documentImages,
  document: [...documentImages,
    app('ghcr.io/haawklabs/globalstack/document-functions:rollback-bad-v1', 'document-app', 'Dockerfile.bad-revision', { BASE_IMAGE: 'ghcr.io/haawklabs/globalstack/document-functions:local' }),
  ],
  financial: [
    app('ghcr.io/haawklabs/globalstack/financial-api:local', 'financial-app'),
    app('ghcr.io/haawklabs/globalstack/financial-api:bad', 'financial-app', 'Dockerfile.bad'),
  ],
  'support-agent': [
    app('ghcr.io/haawklabs/globalstack/support-agent:local', 'support-agent-app'),
    app('ghcr.io/haawklabs/globalstack/support-agent:bad', 'support-agent-app', 'Dockerfile.bad'),
    app('ghcr.io/haawklabs/globalstack/support-agent-functions:local', 'support-agent-app', 'Dockerfile.functions'),
  ],
  'ai-gateway': [
    app('ghcr.io/haawklabs/globalstack/ai-gateway-stub:local', 'ai-gateway-app'),
    app(bicepImage, 'tools/bicep'),
  ],
  insights: [
    app(insightsCompiler, 'tools/bicep', 'Dockerfile.insights'),
    app('ghcr.io/haawklabs/globalstack/insights-processor:local', 'insights-app', 'Dockerfile.processor'),
    app('ghcr.io/haawklabs/globalstack/insights-copilot:local', 'insights-app', 'Dockerfile.copilot'),
    app('ghcr.io/haawklabs/globalstack/insights-copilot:bad', 'insights-app', 'Dockerfile.copilot-bad'),
  ],
};

const exists = tag => { try { execFileSync('docker', ['image', 'inspect', tag], { stdio: 'ignore' }); return true; } catch { return false; } };

async function buildRegressionScanner() {
  const directory = await mkdtemp(join(tmpdir(), 'globalstack-scanner-'));
  try {
    await writeFile(join(directory, 'regression.ndb'), eicarSignature);
    await writeFile(join(directory, 'Dockerfile'), 'ARG SCANNER_BASE_IMAGE\nFROM ${SCANNER_BASE_IMAGE}\nCOPY --chown=10001:10001 regression.ndb /var/lib/clamav/\n');
    execFileSync('docker', ['build', '--pull=false', '--build-arg', 'SCANNER_BASE_IMAGE=ghcr.io/haawklabs/globalstack/document-scanner:local', '-t', regressionScannerImage, directory], { stdio: 'inherit' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function buildScenarioImages(groups, { rebuild = false, log = console.log } = {}) {
  if (groups.includes('full-application')) {
    const backends = [documentPostgresImage];
    if (microsoftEulaAccepted()) {
      const { messagingEmulatorImages } = await import('../../../packages/azure-data-plane/src/messaging-emulators.mjs');
      backends.push(...Object.values(messagingEmulatorImages));
    }
    for (const image of backends) {
      if (exists(image)) continue;
      log(`pulling ${image}`);
      execFileSync('docker', ['pull', image], { stdio: 'inherit', timeout: 300000 });
    }
  }
  const wanted = [...new Set(groups.flatMap(group => scenarioImages[group] ?? []))];
  for (const image of wanted) {
    if (!rebuild && exists(image.tag)) { log(`image ${image.tag} present`); continue; }
    log(`building ${image.tag}`);
    if (image.regressionScanner) { await buildRegressionScanner(); continue; }
    const args = ['build', '-t', image.tag, '-f', join(image.context, image.file)];
    for (const [key, value] of Object.entries(image.buildArgs)) args.push('--build-arg', `${key}=${value}`);
    execFileSync('docker', [...args, image.context], { stdio: 'inherit' });
  }
}
