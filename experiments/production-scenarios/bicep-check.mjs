import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const sha256 = value => createHash('sha256').update(value).digest('hex');

// Built from tools/bicep/Dockerfile by the regression gate.
export const insightsCompiler = 'ghcr.io/haawklabs/globalstack/bicep:0.49.2';
export const bicepImage = 'ghcr.io/haawklabs/globalstack/bicep:0.48.1';

// Both local gates compile the entry points they deploy. Bicep resolves nested modules.
export function compileInsights() {
  return compileCheck({ image: insightsCompiler, directory: fileURLToPath(new URL('./insights-infra/', import.meta.url)),
    names: ['events', 'foundation', 'main', 'probe-job'] });
}

export async function compileCheck({ image = bicepImage, directory = fileURLToPath(new URL('./ai-gateway-infra/', import.meta.url)), names = ['foundation', 'main', 'probe-job', 'models-local'] } = {}) {
  if (!names.length) throw new Error('No Bicep templates selected');
  const run = args => execFileSync('docker', ['run', '--rm', '--pull', 'never', '--network', 'none', '-v', `${directory}:/w:ro`, image, ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 300000, maxBuffer: 32 * 1024 * 1024 });
  const strip = text => { const value = JSON.parse(text); delete value.metadata?._generator; return JSON.stringify(value); };
  const files = [];
  let version = null;
  try { version = run(['--version']).trim(); } catch (error) { return { ok: false, error: String(error.stderr ?? error.message).slice(0, 400) }; }
  const pin = image.split(':').at(-1);
  if (version.split(' ')[3] !== pin) return { ok: false, runner: image, version, error: 'Unexpected compiler version' };
  for (const name of names) {
    try {
      const committed = await readFile(join(directory, 'compiled', `${name}.json`), 'utf8');
      files.push({ name, ok: strip(run(['build', `/w/${name}.bicep`, '--stdout'])) === strip(committed), sha256: sha256(committed) });
    } catch (error) { files.push({ name, ok: false, error: String(error.stderr ?? error.message).slice(0, 400) }); }
  }
  return { ok: files.every(file => file.ok), runner: image, version, files };
}
