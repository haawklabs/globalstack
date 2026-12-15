import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { localCertificateUsable } from '../../packages/core/src/local-certificate.mjs';
import { globalstackVersion } from '../../packages/core/src/version.mjs';
import { configuredHost, endpointDefinitions, graderEnabled, graderEndpoint } from './endpoints.mjs';
import { messagingEngineEnabled } from '../../packages/azure-data-plane/src/messaging-emulators.mjs';

const docs = anchor => `https://github.com/haawklabs/globalstack/blob/main/docs/troubleshooting.md#${anchor}`;
const localId = '00000000-0000-0000-0000-000000000000';
const localClientId = '11111111-1111-1111-1111-111111111111';
const minimumNode = [22, 23, 0];
const loopback = value => /^(https?:\/\/)?(localhost|127\.0\.0\.1|\[::1\]|[a-z0-9.-]+\.localhost)(:\d+)?(\/|$)/i.test(String(value ?? ''));
const pass = (detail, extra = {}) => ({ status: 'pass', detail, ...extra });
const warn = (detail, fix, extra = {}) => ({ status: 'warn', detail, fix, ...extra });
const fail = (detail, fix, extra = {}) => ({ status: 'fail', detail, fix, ...extra });
const skip = detail => ({ status: 'skip', detail });

/** What the checks read from the machine. Tests replace these. */
export function systemContext(overrides = {}) {
  return {
    env: process.env,
    nodeVersion: process.versions.node,
    home: homedir(),
    endpoint: new URL('http://127.0.0.1:4770'),
    async health(url) {
      const response = await fetch(new URL('/_globalstack/health', url), { redirect: 'error', signal: AbortSignal.timeout(3000) });
      const body = response.ok ? await response.json() : null;
      return body?.status === 'ok' ? body : null;
    },
    portFree: (port, host) => new Promise(resolve => {
      const probe = createServer();
      probe.once('error', error => resolve(error.code !== 'EADDRINUSE' && error.code !== 'EACCES' ? true : error.code));
      probe.listen(port, host, () => probe.close(() => resolve(true)));
    }),
    run: (command, args) => new Promise(resolve => {
      execFile(command, args, { timeout: 8000 }, (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) }));
    }),
    read: file => readFile(file, 'utf8').catch(() => null),
    ...overrides,
  };
}

const docker = async context => {
  context.dockerState ??= context.run('docker', ['version', '--format', '{{.Server.Version}}']);
  return context.dockerState;
};
const running = async context => {
  context.healthState ??= context.health(context.endpoint).catch(() => null);
  return context.healthState;
};

/** Every check, in the order it is reported. Each returns { status, detail, fix?, docs? }. */
export const checks = [
  { id: 'node.version', title: 'Node.js version', async run({ nodeVersion }) {
    const parts = nodeVersion.split('.').map(Number);
    const ok = parts[0] > minimumNode[0] || parts[0] === minimumNode[0] && (parts[1] > minimumNode[1] || parts[1] === minimumNode[1] && parts[2] >= minimumNode[2]);
    return ok ? pass(`Node.js ${nodeVersion}`) : fail(`Node.js ${nodeVersion} is older than ${minimumNode.join('.')}.`, `Install Node.js ${minimumNode.join('.')} or later.`);
  } },
  { id: 'emulator.running', title: 'Running emulator', async run(context) {
    const health = await running(context);
    if (!health) return warn(`No GlobalStack answers at ${context.endpoint.origin}.`, 'Start it with "globalstack start", or pass --endpoint <url>.', { docs: docs('connection-refused-on-a-data-plane-port') });
    if (health.version && health.version !== globalstackVersion) {
      return warn(`GlobalStack ${health.version} is running, but this command is version ${globalstackVersion}.`, 'Restart the emulator so both are the same version.');
    }
    return pass(`GlobalStack ${health.version ?? '(unknown version)'} at ${context.endpoint.origin}${health.tls ? `, HTTPS on port ${health.tls.port}` : ''}`);
  } },
  { id: 'ports.free', title: 'Listener ports', async run(context) {
    if (await running(context)) return skip('An emulator is running, so its ports are in use by it.');
    const busy = [];
    for (const definition of [...endpointDefinitions, ...(graderEnabled(context.env) ? [graderEndpoint] : [])]) {
      const value = context.env[definition.env];
      if (value === 'off' || value === '0') continue;
      if (definition.name === 'amqps' && !(messagingEngineEnabled(context.env) && ![undefined, '', 'off'].includes(context.env.GLOBALSTACK_TLS_PORT))) continue;
      const port = Number(value ?? definition.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) { busy.push(`${definition.env}=${value} is not a port`); continue; }
      const free = await context.portFree(port, configuredHost(definition.name, context.env));
      if (free !== true) busy.push(`${port} (${definition.label}, ${definition.env}) ${free === 'EACCES' ? 'needs more privileges' : 'is in use'}`);
    }
    return busy.length ? fail(`Not available: ${busy.join('; ')}.`, 'Set the named variable to another port, or start with --random-ports.', { docs: docs('unable-to-start-globalstack-port--is-already-in-use') })
      : pass('Every configured port is free.');
  } },
  { id: 'docker.daemon', title: 'Docker daemon', async run(context) {
    const result = await docker(context);
    if (result.code === 0) return pass(`Docker ${result.stdout.trim()}`);
    if (result.code === 'ENOENT') return warn('The docker command is not installed.', 'Install Docker if you use runners or Docker workloads. The emulator itself does not need it.');
    if (/permission denied/i.test(result.stderr)) return fail('Docker is installed but this user cannot reach its socket.', 'Add your user to the docker group, or use rootless Docker.', { docs: docs('docker-workloads-are-disabled') });
    return warn('Docker is installed but the daemon does not answer.', 'Start Docker if you use runners or Docker workloads.');
  } },
  { id: 'docker.workloads', title: 'Docker workloads', async run(context) {
    const enabled = /^(1|true)$/i.test(context.env.GLOBALSTACK_ENABLE_DOCKER_WORKLOADS ?? '');
    if (!enabled) return pass('Docker workloads are off (GLOBALSTACK_ENABLE_DOCKER_WORKLOADS is not set).');
    return (await docker(context)).code === 0 ? pass('Docker workloads are on and Docker answers.')
      : fail('GLOBALSTACK_ENABLE_DOCKER_WORKLOADS is on but Docker does not answer.', 'Start Docker or unset the variable.', { docs: docs('docker-workloads-are-disabled') });
  } },
  { id: 'docker.images', title: 'Runner images', async run(context) {
    if ((await docker(context)).code !== 0) return skip('Docker does not answer.');
    const listed = await context.run('docker', ['images', '--format', '{{.Repository}}:{{.Tag}}', 'ghcr.io/haawklabs/globalstack/*']);
    const images = listed.stdout.split('\n').map(line => line.trim()).filter(Boolean);
    return images.length ? pass(`${images.length} local GlobalStack image${images.length === 1 ? '' : 's'}: ${images.slice(0, 4).join(', ')}${images.length > 4 ? ', ...' : ''}`)
      : warn('No GlobalStack runner images are present.', 'Build them before using a runner: npm run smoke:platform-runners.', { docs: docs('runner-images-changed-under-me') });
  } },
  { id: 'env.identity', title: 'Subscription and identity variables', async run({ env }) {
    const expected = { ARM_SUBSCRIPTION_ID: localId, AZURE_SUBSCRIPTION_ID: localId, GLOBALSTACK_AZURE_SUBSCRIPTION_ID: null, ARM_TENANT_ID: localId, AZURE_TENANT_ID: localId,
      GLOBALSTACK_AZURE_TENANT_ID: null, ARM_CLIENT_ID: localClientId, AZURE_CLIENT_ID: localClientId };
    const custom = Object.keys(expected).filter(name => name.startsWith('GLOBALSTACK_') && env[name]);
    const stray = Object.entries(expected).filter(([name, value]) => value && env[name] && env[name].toLowerCase() !== value
      && env[name] !== env[name.replace(/^(ARM|AZURE)_/, 'GLOBALSTACK_AZURE_')]).map(([name]) => name);
    if (stray.length) {
      return warn(`${stray.join(', ')} ${stray.length === 1 ? 'is' : 'are'} set to a value that is not the local identity. The emulator adopts it, and tools may target Azure.`,
        'Unset the variable, or run eval "$(globalstack env)" in this shell.', { docs: docs('403-authorizationfailed-with-globalstacksubscriptionmismatch') });
    }
    return pass(custom.length ? `Local identity overridden on purpose by ${custom.join(', ')}.` : `Subscription and tenant ${localId} (the local defaults).`);
  } },
  { id: 'env.hosts', title: 'Bind address and allowed hosts', async run({ env }) {
    const host = env.GLOBALSTACK_ARM_HOST ?? env.GLOBALSTACK_HOST ?? '127.0.0.1';
    const allowed = env.GLOBALSTACK_ALLOWED_HOSTS ? ` Allowed hosts: ${env.GLOBALSTACK_ALLOWED_HOSTS}.` : '';
    return ['0.0.0.0', '::', '[::]'].includes(host)
      ? warn(`The management API binds ${host}, so other machines on the network can reach it.${allowed}`, 'Bind 127.0.0.1 unless you run in a container that publishes only loopback ports.', { docs: docs('403-hostnotallowed') })
      : pass(`The management API binds ${host}.${allowed}`);
  } },
  { id: 'tls.certificate', title: 'Local certificate', async run({ env, home, read }) {
    const file = env.GLOBALSTACK_TLS_CERT_FILE ?? join(env.GLOBALSTACK_TLS_DIR ?? join(home, '.globalstack', 'tls'), 'globalstack-local.crt');
    const certificate = await read(file);
    if (!certificate) return skip('No local certificate yet. "globalstack start --tls" creates one.');
    return env.GLOBALSTACK_TLS_CERT_FILE || localCertificateUsable(certificate) ? pass(file)
      : warn(`${file} expires soon or does not cover every local name.`, 'Start with --tls once; the certificate is replaced, then trust the new file in your tools.');
  } },
  { id: 'tools.terraform', title: 'Terraform and OpenTofu', async run({ env }) {
    const set = ['ARM_CLIENT_ID', 'ARM_CLIENT_SECRET', 'ARM_SUBSCRIPTION_ID', 'ARM_TENANT_ID'].filter(name => env[name]);
    const target = env.ARM_METADATA_HOSTNAME ?? env.ARM_ENDPOINT ?? env.ARM_RESOURCE_MANAGER_ENDPOINT;
    if (!set.length && !target) return skip('No ARM_* variables are set in this shell.');
    if (!target) return warn(`${set.join(', ')} ${set.length === 1 ? 'is' : 'are'} set but no local endpoint is. The azurerm and AzAPI providers would deploy to Azure.`,
      'Set ARM_METADATA_HOSTNAME to the HTTPS listener, for example localhost:4771.', { docs: docs('terraform-or-opentofu-provider-errors') });
    return loopback(target) ? pass(`Providers are pointed at ${target}.`)
      : warn(`The provider endpoint ${target} is not a local address.`, 'Point ARM_METADATA_HOSTNAME at the HTTPS listener, for example localhost:4771.', { docs: docs('terraform-or-opentofu-provider-errors') });
  } },
  { id: 'tools.azure-cli', title: 'Azure CLI active cloud', async run({ env, home, read }) {
    const directory = env.AZURE_CONFIG_DIR ?? join(home, '.azure');
    const config = await read(join(directory, 'config'));
    if (config === null) return skip(`No Azure CLI configuration in ${directory}.`);
    const cloud = /^\[cloud\][^[]*?^name\s*=\s*(.+)$/ms.exec(config)?.[1].trim() ?? 'AzureCloud';
    return cloud === 'GlobalStack' ? pass(`The active cloud in ${directory} is GlobalStack.`)
      : warn(`The active cloud in ${directory} is ${cloud}, so az commands in this shell go to Azure.`, 'Run eval "$(globalstack env --tool az)" in this shell. Use "az rest" with the local token otherwise.', { docs: docs('azure-cli-asks-you-to-log-in') });
  } },
  { id: 'tools.pulumi', title: 'Pulumi', async run({ env }) {
    if (!Object.keys(env).some(name => name.startsWith('PULUMI_'))) return skip('No PULUMI_* variables are set in this shell.');
    const target = env.ARM_ENDPOINT ?? env.ARM_METADATA_HOSTNAME ?? env.AZURE_RESOURCE_MANAGER_ENDPOINT;
    return target && loopback(target) ? pass(`Pulumi's Azure provider is pointed at ${target}.`)
      : warn('Pulumi variables are set but the Azure provider is not pointed at a local endpoint.', 'Run the Pulumi runner, or set the ARM_* variables from "globalstack env".', { docs: 'https://github.com/haawklabs/globalstack/blob/main/docs/iac/pulumi.md' });
  } },
];

/** Runs every check. A check that throws is reported as failed, so one broken probe never hides the others. */
export async function runDoctor(context = systemContext(), list = checks) {
  const results = [];
  for (const check of list) {
    let result;
    try { result = await check.run(context); }
    catch (error) { result = fail(`The check itself failed: ${error.message}`, 'Report this with the output of "globalstack doctor --json".'); }
    results.push({ id: check.id, title: check.title, ...result });
  }
  const count = status => results.filter(result => result.status === status).length;
  return { version: globalstackVersion, checks: results, summary: { pass: count('pass'), warn: count('warn'), fail: count('fail'), skip: count('skip') } };
}

/** Report as text: one line per check, with the fix and a link under anything that needs attention. */
export function formatDoctor(report) {
  const label = { pass: 'ok  ', warn: 'WARN', fail: 'FAIL', skip: 'skip' };
  const lines = [`GlobalStack ${report.version} doctor`, ''];
  for (const check of report.checks) {
    lines.push(`${label[check.status]}  ${check.title}: ${check.detail}`);
    if (check.fix) lines.push(`      Fix: ${check.fix}`);
    if (check.docs && check.status !== 'pass') lines.push(`      See: ${check.docs}`);
  }
  const { summary } = report;
  lines.push('', `${summary.pass} ok, ${summary.warn} warning${summary.warn === 1 ? '' : 's'}, ${summary.fail} failed, ${summary.skip} skipped.`);
  return lines.join('\n');
}
