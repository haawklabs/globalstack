import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('../../', import.meta.url));
// These packs use in-process local runtimes. Native platform checks run separately.
const services = [
  'functions', 'virtual-network', 'dns-zones', 'key-vault', 'activity-log-audit', 'api-management',
  'app-configuration', 'container-registry', 'cosmos', 'event-grid', 'event-hubs', 'files', 'front-door-cdn',
  'identity-rbac', 'load-balancing', 'logic-workflows', 'monitor-logs', 'monitor-metrics-alerts',
  'service-discovery', 'storage', 'synapse-warehouse', 'waf-policy',
];
const runScript = promisify(execFile), limit = 120000;

async function check(service) {
  try {
    const { stdout } = await runScript(process.execPath, [`scripts/e2e/e2e-azure-${service}-parity.mjs`, '--skip-platforms'], {
      cwd: root, timeout: limit, maxBuffer: 64 * 1024 * 1024,
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
    });
    const cases = stdout.match(/^PASS /gm)?.length;
    if (!cases) throw Object.assign(new Error('no case ran'), { stdout });
    console.log(`PASS ${service} (${cases} cases)`);
  } catch (error) {
    process.exitCode = 1;
    console.error(`FAIL ${service}: ${error.killed ? `stopped after ${limit / 1000} seconds` : error.message}\n${error.stdout}`);
  }
}

// Output is printed per service, so the checks that run together do not mix their lines.
const queue = [...services];
await Promise.all(Array.from({ length: 4 }, async () => {
  while (queue.length) await check(queue.shift());
}));
