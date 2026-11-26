// Builds the application images each scenario deploys, from the committed Dockerfiles.
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

// The vendor ClamAV database is not redistributable, so the regression scanner carries one
// harmless signature for the standard EICAR test string that scenario 1's detection probe uploads.
export const regressionScannerImage = 'globalstack/document-scanner:regression';
const eicarSignature = 'Eicar-Test-Signature:0:*:'
  + Buffer.from('X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*').toString('hex') + '\n';

const app = (tag, directory, file = 'Dockerfile', buildArgs = {}) => ({ tag, context: resolve(root, directory), file, buildArgs });

export const scenarioImages = {
  document: [
    app('globalstack/document-scanner:pilot', 'document-app/scanner'),
    { tag: regressionScannerImage, after: 'globalstack/document-scanner:pilot', regressionScanner: true },
    app('globalstack/document-functions:pilot', 'document-app'),
    app('globalstack/document-ingress:pilot', 'document-app', 'Dockerfile.ingress'),
    app('globalstack/document-functions:rollback-bad-v1', 'document-app', 'Dockerfile.bad-revision', { BASE_IMAGE: 'globalstack/document-functions:pilot' }),
  ],
  financial: [
    app('globalstack/financial-api:pilot', 'financial-app'),
    app('globalstack/financial-api:bad', 'financial-app', 'Dockerfile.bad'),
  ],
  'support-agent': [
    app('globalstack/support-agent:pilot', 'support-agent-app'),
    app('globalstack/support-agent:bad', 'support-agent-app', 'Dockerfile.bad'),
    app('globalstack/support-agent-functions:pilot', 'support-agent-app', 'Dockerfile.functions'),
  ],
  'ai-gateway': [
    app('globalstack/ai-gateway-stub:pilot', 'ai-gateway-app'),
    app('globalstack/bicep:0.48.1', 'tools/bicep'),
  ],
  insights: [
    app('globalstack/insights-processor:pilot', 'insights-app', 'Dockerfile.processor'),
    app('globalstack/insights-copilot:pilot', 'insights-app', 'Dockerfile.copilot'),
    app('globalstack/insights-copilot:bad', 'insights-app', 'Dockerfile.copilot-bad'),
  ],
};

const exists = tag => { try { execFileSync('docker', ['image', 'inspect', tag], { stdio: 'ignore' }); return true; } catch { return false; } };

async function buildRegressionScanner() {
  const directory = await mkdtemp(join(tmpdir(), 'globalstack-scanner-'));
  try {
    await writeFile(join(directory, 'regression.ndb'), eicarSignature);
    await writeFile(join(directory, 'Dockerfile'), 'ARG SCANNER_BASE_IMAGE\nFROM ${SCANNER_BASE_IMAGE}\nCOPY --chown=10001:10001 regression.ndb /var/lib/clamav/\n');
    execFileSync('docker', ['build', '--pull=false', '--build-arg', 'SCANNER_BASE_IMAGE=globalstack/document-scanner:pilot', '-t', regressionScannerImage, directory], { stdio: 'inherit' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function buildScenarioImages(groups, { rebuild = false, log = console.log } = {}) {
  const wanted = [...new Set(groups)].flatMap(group => scenarioImages[group] ?? []);
  for (const image of wanted) {
    if (!rebuild && exists(image.tag)) { log(`image ${image.tag} present`); continue; }
    log(`building ${image.tag}`);
    if (image.regressionScanner) { await buildRegressionScanner(); continue; }
    const args = ['build', '-t', image.tag, '-f', join(image.context, image.file)];
    for (const [key, value] of Object.entries(image.buildArgs)) args.push('--build-arg', `${key}=${value}`);
    execFileSync('docker', [...args, image.context], { stdio: 'inherit' });
  }
}
