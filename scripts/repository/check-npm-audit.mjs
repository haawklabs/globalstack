import { execFileSync } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const severities = ['info', 'low', 'moderate', 'high', 'critical'];

// Reviewed advisories with no patched release. Each entry expires so it is re-reviewed.
export const reviewedAdvisories = new Map([
  ['GHSA-fc5q-39xc-vjpf', {
    expires: '2026-12-31',
    reason: 'picomatch has no patched release. It reaches the Pulumi sample only through node-gyp, which globs fixed install-time paths, not untrusted patterns.',
  }],
]);

export function auditFailures(report, { level = 'moderate', today = new Date(), reviewed = reviewedAdvisories } = {}) {
  const minimum = severities.indexOf(level);
  if (minimum < 0) throw new Error(`Unknown audit level: ${level}`);
  if (!report || typeof report.vulnerabilities !== 'object') throw new Error('An npm audit JSON report is required.');
  const day = today.toISOString().slice(0, 10);
  const failures = [];
  for (const [name, entry] of Object.entries(report.vulnerabilities)) {
    if (severities.indexOf(entry.severity) < minimum) continue;
    for (const via of entry.via ?? []) {
      // String entries point at another package that carries its own advisory record.
      if (typeof via === 'string') continue;
      if (severities.indexOf(via.severity) < minimum) continue;
      const id = String(via.url ?? '').split('/').pop();
      const exception = reviewed.get(id);
      if (exception && day <= exception.expires) continue;
      failures.push(`${name}: ${id || via.title} (${via.severity})${exception ? ' review expired' : ''}`);
    }
  }
  return [...new Set(failures)];
}

async function main(argv) {
  const [directory = '.', ...flags] = argv;
  const level = flags.find(flag => flag.startsWith('--audit-level='))?.split('=')[1] ?? 'moderate';
  const omitDev = flags.includes('--omit=dev');
  const cwd = await realpath(directory);
  let output;
  try {
    output = execFileSync('npm', ['audit', '--json', ...(omitDev ? ['--omit=dev'] : [])], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  } catch (error) {
    // npm audit exits nonzero when it finds advisories; the JSON report is still on stdout.
    output = error.stdout;
  }
  const failures = auditFailures(JSON.parse(output), { level });
  if (failures.length) {
    console.error(`Unreviewed ${level}+ advisories in ${directory}:\n${failures.map(line => `- ${line}`).join('\n')}`);
    process.exit(1);
  }
  console.log(`No unreviewed ${level}+ advisories in ${directory}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2));
