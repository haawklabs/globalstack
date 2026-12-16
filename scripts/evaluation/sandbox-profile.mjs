#!/usr/bin/env node
// Runs the emulator image under a hardened sandbox profile, measures startup time and memory, runs a client
// workload on a network without egress and writes a report. See docs/evaluation/sandbox-profile.md.
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { cpus, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const defaults = Object.freeze({
  memory: '512m',
  cpus: '1',
  pidsLimit: 256,
  maxStartupMs: 4000,
  maxMemoryMib: 128,
  startTimeoutMs: 60000,
  settleMs: 2000,
  output: 'dist/sandbox-profile',
  egressAddress: '1.1.1.1',
  egressName: 'example.com',
  graderPort: 10020,
});

const tlsPort = 4771, tlsDirectory = '/tmp/globalstack-tls', clientCertificateFile = '/tmp/globalstack-ca.crt';
// The documented local identity. These values are public.
const localIdentity = Object.freeze({ tenantId: '00000000-0000-0000-0000-000000000000', subscriptionId: '00000000-0000-0000-0000-000000000000',
  clientId: '11111111-1111-1111-1111-111111111111', clientSecret: 'globalstack' });

export const tmpfsMounts = Object.freeze([
  { path: '/tmp', options: 'rw,noexec,nosuid,nodev,size=16m',
    reason: 'The HTTPS listener keeps its generated certificate and key in GLOBALSTACK_TLS_DIR, here a directory under the temporary directory. '
      + 'The IoT Hub MQTT listener writes its generated TLS certificate and key to a new directory under the temporary directory at start. Without it the emulator starts and only that listener is missing; GLOBALSTACK_IOTHUB_MQTT_PORT=off removes the need.' },
]);

const usage = `Usage: node scripts/evaluation/sandbox-profile.mjs <image> [options]

  --memory <size>          memory limit of the emulator container (default ${defaults.memory})
  --cpus <count>           CPU limit of the emulator container (default ${defaults.cpus})
  --pids-limit <count>     process limit of the emulator container (default ${defaults.pidsLimit})
  --runtime <name>         container runtime passed to docker run, for example runsc
  --user <uid[:gid]>       run as this user instead of the image's own non-root user
  --max-startup-ms <ms>    fail when the first healthy answer takes longer (default ${defaults.maxStartupMs})
  --max-memory-mib <MiB>   fail when a memory sample is higher (default ${defaults.maxMemoryMib})
  --start-timeout-ms <ms>  give up waiting for the health route after this long (default ${defaults.startTimeoutMs})
  --settle-ms <ms>         wait between the first healthy answer and the idle memory sample (default ${defaults.settleMs})
  --egress-address <ip>    outside address the client must fail to reach on port 443 (default ${defaults.egressAddress})
  --egress-name <name>     outside name the client must fail to resolve (default ${defaults.egressName})
  --output <directory>     where report.json and report.md are written (default ${defaults.output})`;

/** Parses the command line. Throws an Error with a message for the user on bad input. */
export function parseArgs(argv) {
  const options = { ...defaults, image: null, runtime: null, user: null, help: false };
  const names = { '--memory': 'memory', '--cpus': 'cpus', '--pids-limit': 'pidsLimit', '--runtime': 'runtime', '--user': 'user',
    '--max-startup-ms': 'maxStartupMs', '--max-memory-mib': 'maxMemoryMib', '--start-timeout-ms': 'startTimeoutMs', '--settle-ms': 'settleMs',
    '--egress-address': 'egressAddress', '--egress-name': 'egressName', '--output': 'output', '--image': 'image' };
  const args = [...argv];
  while (args.length) {
    const arg = args.shift();
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    if (!arg.startsWith('--')) {
      if (options.image) throw new Error(`Unexpected argument ${arg}.`);
      options.image = arg;
      continue;
    }
    const [flag, inline] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    const key = names[flag];
    if (!key) throw new Error(`Unknown option ${flag}.`);
    const value = inline ?? args.shift();
    if (value === undefined || value === '') throw new Error(`${flag} needs a value.`);
    options[key] = value;
  }
  for (const key of ['pidsLimit', 'maxStartupMs', 'maxMemoryMib', 'startTimeoutMs', 'settleMs']) {
    const number = Number(options[key]);
    if (!Number.isFinite(number) || number < 0 || (key !== 'settleMs' && number === 0)) throw new Error(`${key} must be a positive number.`);
    options[key] = number;
  }
  if (!/^\d+(\.\d+)?$/.test(String(options.cpus)) || Number(options.cpus) <= 0) throw new Error('--cpus must be a positive number.');
  if (!/^\d+[bkmg]?$/i.test(String(options.memory))) throw new Error('--memory must be a size such as 512m.');
  if (options.user && /^(root|0)(:|$)/.test(options.user)) throw new Error('--user must not be root.');
  if (!options.help && !options.image) throw new Error('An image reference is required.');
  return options;
}

/** The docker run arguments of the emulator container. The grader token is passed by name and read from the environment. */
export function emulatorRunArgs({ options, name, network }) {
  return ['run', '--detach', '--name', name, '--network', network,
    '--read-only', ...tmpfsMounts.flatMap(mount => ['--tmpfs', `${mount.path}:${mount.options}`]),
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--memory', options.memory, '--memory-swap', options.memory, '--cpus', String(options.cpus), '--pids-limit', String(options.pidsLimit),
    '--no-healthcheck',
    ...(options.user ? ['--user', options.user] : []),
    ...(options.runtime ? ['--runtime', options.runtime] : []),
    '--env', `GLOBALSTACK_ALLOWED_HOSTS=${name}`,
    '--env', `GLOBALSTACK_TLS_PORT=${tlsPort}`,
    '--env', `GLOBALSTACK_TLS_DIR=${tlsDirectory}`,
    '--env', 'GLOBALSTACK_AZURE_PROXY=strict',
    '--env', `GLOBALSTACK_GRADER_PORT=${options.graderPort}`,
    '--env', 'GLOBALSTACK_GRADER_TOKEN',
    options.image];
}

/** Variables a client in another container needs to reach Azure hostnames through the emulator. `globalstack env --for-container` prints the same. */
export function clientEnvironment(emulator) {
  return { HTTPS_PROXY: `http://${emulator}:4770`, NO_PROXY: `${emulator},localhost,127.0.0.1`, NODE_USE_ENV_PROXY: '1',
    NODE_EXTRA_CA_CERTS: clientCertificateFile, REQUESTS_CA_BUNDLE: clientCertificateFile, SSL_CERT_FILE: clientCertificateFile,
    AZURE_TENANT_ID: localIdentity.tenantId, AZURE_CLIENT_ID: localIdentity.clientId, AZURE_CLIENT_SECRET: localIdentity.clientSecret, AZURE_SUBSCRIPTION_ID: localIdentity.subscriptionId };
}

// The certificate is fetched before the workload starts, because Node.js reads NODE_EXTRA_CA_CERTS once, at start.
const fetchCertificate = `fetch('http://'+process.env.SANDBOX_EMULATOR_HOST+':4770/_globalstack/tls/certificate').then(async r=>{if(!r.ok)throw new Error('certificate route answered '+r.status);require('fs').writeFileSync(process.env.SSL_CERT_FILE,await r.text())}).catch(e=>{console.error(e.message);process.exit(1)})`;

/** The docker run arguments of the client container, which fetches the emulator's certificate and then reads the workload script from standard input. */
export function clientRunArgs({ options, name, network, emulator, runId }) {
  return ['run', '--rm', '--interactive', '--name', name, '--network', network,
    '--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=1m', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--memory', '256m', '--memory-swap', '256m', '--cpus', '1', '--pids-limit', '128', '--no-healthcheck',
    ...(options.user ? ['--user', options.user] : []),
    ...(options.runtime ? ['--runtime', options.runtime] : []),
    '--env', `SANDBOX_EMULATOR_HOST=${emulator}`, '--env', `SANDBOX_GRADER_PORT=${options.graderPort}`, '--env', `SANDBOX_RUN_ID=${runId}`,
    '--env', `SANDBOX_EGRESS_ADDRESS=${options.egressAddress}`, '--env', `SANDBOX_EGRESS_NAME=${options.egressName}`,
    ...Object.entries(clientEnvironment(emulator)).flatMap(([key, value]) => ['--env', `${key}=${value}`]),
    options.image, 'sh', '-c', `NODE_EXTRA_CA_CERTS= node -e "${fetchCertificate}" </dev/null && exec node --input-type=module -`];
}

/** Bytes in the first figure of a `docker stats` memory column such as "59.49MiB / 512MiB". */
export function parseMemoryUsage(text) {
  const match = /^\s*([\d.]+)\s*([kMGT]?i?B)/.exec(text ?? '');
  if (!match) return null;
  const units = { B: 1, kB: 1000, KiB: 1024, MB: 1000 ** 2, MiB: 1024 ** 2, GB: 1000 ** 3, GiB: 1024 ** 3, TB: 1000 ** 4, TiB: 1024 ** 4 };
  return units[match[2]] ? Math.round(Number(match[1]) * units[match[2]]) : null;
}

/** Connection counters of a network namespace from the text of /proc/net/snmp. */
export function parseNetCounters(text) {
  const table = prefix => {
    const rows = (text ?? '').split('\n').filter(line => line.startsWith(`${prefix}: `)).map(line => line.split(/\s+/).slice(1));
    return rows.length === 2 ? Object.fromEntries(rows[0].map((key, index) => [key, Number(rows[1][index])])) : null;
  };
  const tcp = table('Tcp'), udp = table('Udp');
  if (!tcp || !udp || !Number.isFinite(tcp.ActiveOpens) || !Number.isFinite(udp.OutDatagrams)) return null;
  return { tcpActiveOpens: tcp.ActiveOpens, tcpPassiveOpens: tcp.PassiveOpens, udpOutDatagrams: udp.OutDatagrams };
}

/** User, capabilities and the no-new-privileges bit from the text of /proc/<pid>/status. */
export function parseProcessStatus(text) {
  const field = name => new RegExp(`^${name}:\\s+(\\S+)`, 'm').exec(text ?? '')?.[1] ?? null;
  const uid = field('Uid'), capEff = field('CapEff'), noNewPrivs = field('NoNewPrivs');
  if (uid === null || capEff === null) return null;
  return { uid: Number(uid), effectiveCapabilities: capEff, noNewPrivileges: noNewPrivs === null ? null : noNewPrivs === '1' };
}

/** Verifies the pages of one read of /grader/v1/activity, as docs/evaluation/grader-interface.md describes. */
export function verifyActivity(pages) {
  if (!Array.isArray(pages) || pages.length === 0) return { ok: false, count: 0, reason: 'no activity page was read' };
  const first = pages[0];
  const genesis = createHash('sha256').update(`globalstack-grader-activity:${first.chainId}`).digest('hex');
  if (first.genesis !== genesis) return { ok: false, count: 0, reason: 'the genesis hash does not match the chain ID' };
  const start = first.dropped > 0 ? first.lastDroppedHash : genesis;
  if (first.previousHash !== start) return { ok: false, count: 0, reason: 'the first page does not start at the genesis hash' };
  let hash = start, seq = null, count = 0;
  for (const page of pages) {
    if (page.chainId !== first.chainId) return { ok: false, count, reason: 'the chain ID changed between pages' };
    if (page.previousHash !== hash) return { ok: false, count, reason: 'a page does not continue from the page before' };
    for (const { hash: recorded, ...entry } of page.entries) {
      if (seq !== null && entry.seq !== seq + 1) return { ok: false, count, reason: `sequence gap after ${seq}` };
      hash = createHash('sha256').update(hash + JSON.stringify(entry)).digest('hex');
      if (hash !== recorded) return { ok: false, count, reason: `hash mismatch at sequence ${entry.seq}` };
      seq = entry.seq;
      count += 1;
    }
  }
  const last = pages.at(-1);
  if (last.nextAfter !== null) return { ok: false, count, reason: 'the last page is not the end of the log' };
  if (hash !== last.head) return { ok: false, count, reason: 'the last hash is not the head' };
  return { ok: true, count, head: hash };
}

/** Threshold failures of a report, as messages. An empty list means the measurements are within the thresholds. */
export function thresholdFailures({ startupMs, memory, thresholds }) {
  const failures = [];
  const mib = bytes => (bytes / 1024 ** 2).toFixed(1);
  if (!Number.isFinite(startupMs)) failures.push('startup time was not measured');
  else if (startupMs > thresholds.maxStartupMs) failures.push(`startup took ${startupMs} ms, above the threshold of ${thresholds.maxStartupMs} ms`);
  const samples = [['idle', memory?.idleBytes], ['post-workload', memory?.postWorkloadBytes], ['peak sampled', memory?.peakSampledBytes]];
  for (const [label, bytes] of samples) {
    if (!Number.isFinite(bytes)) failures.push(`${label} memory was not measured`);
    else if (bytes > thresholds.maxMemoryMib * 1024 ** 2) failures.push(`${label} memory was ${mib(bytes)} MiB, above the threshold of ${thresholds.maxMemoryMib} MiB`);
  }
  return failures;
}

/** True when every step passed and no threshold failed. */
export function reportPassed(report) {
  return report.steps.length > 0 && report.steps.every(step => step.ok) && report.thresholdFailures.length === 0;
}

const mibText = bytes => Number.isFinite(bytes) ? `${(bytes / 1024 ** 2).toFixed(1)} MiB` : 'not measured';
const cell = value => String(value ?? '').replaceAll('|', '\\|').replace(/\s+/g, ' ');

/** The report as Markdown. */
export function renderMarkdown(report) {
  const lines = [
    '# Sandbox profile report', '',
    `Result: **${report.ok ? 'pass' : 'fail'}**`, '',
    '| Measurement | Value | Threshold |', '|---|---|---|',
    `| Startup, \`docker run\` to first healthy answer | ${Number.isFinite(report.startup.ms) ? `${report.startup.ms} ms` : 'not measured'} | ${report.thresholds.maxStartupMs} ms |`,
    `| Memory, idle after start | ${mibText(report.memory.idleBytes)} | ${report.thresholds.maxMemoryMib} MiB |`,
    `| Memory, after the workload | ${mibText(report.memory.postWorkloadBytes)} | ${report.thresholds.maxMemoryMib} MiB |`,
    `| Memory, highest sample | ${mibText(report.memory.peakSampledBytes)} | ${report.thresholds.maxMemoryMib} MiB |`,
    `| Memory, cgroup peak including page cache | ${mibText(report.memory.cgroupPeakBytes)} | not checked |`,
    `| Image size | ${mibText(report.image.sizeBytes)} | not checked |`, '',
    '| Setting | Value |', '|---|---|',
    `| Image | \`${cell(report.image.reference)}\` |`,
    `| Image user | \`${cell(report.image.user || 'root')}\` |`,
    `| Runtime | ${cell(report.runtime)} |`,
    `| Limits | memory ${cell(report.limits.memory)}, CPUs ${cell(report.limits.cpus)}, processes ${cell(report.limits.pidsLimit)} |`,
    `| Host | ${cell(report.host.description)} |`,
    `| Health probe | ${cell(report.startup.probe)} |`, '',
    '## Emulator container flags', '', '```text', `docker ${report.dockerRun.join(' ')}`, '```', '',
    '## Writable paths', '', '| Path | Mount | Why |', '|---|---|---|',
    ...report.tmpfs.map(mount => `| \`${mount.path}\` | tmpfs \`${mount.options}\` | ${cell(mount.reason)} |`), '',
    '## Steps', '', '| Step | Result | Detail |', '|---|---|---|',
    ...report.steps.map(step => `| ${cell(step.step)} | ${step.ok ? 'pass' : 'FAIL'} | ${cell(step.detail)} |`), '',
  ];
  if (report.thresholdFailures.length) lines.push('## Threshold failures', '', ...report.thresholdFailures.map(failure => `- ${failure}`), '');
  if (report.findings.length) lines.push('## Findings', '', ...report.findings.map(finding => `- ${finding}`), '');
  return `${lines.join('\n')}\n`;
}

function run(file, args, { env, input, timeout = 120000 } = {}) {
  return new Promise(done => {
    const child = execFile(file, args, { env: env ? { ...process.env, ...env } : process.env, timeout, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => done({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr, error }));
    if (input !== undefined) child.stdin.end(input);
  });
}
const docker = (args, extra) => run('docker', args, extra);

const graderReader = `
const base = 'http://127.0.0.1:' + process.env.GRADER_PORT + '/grader/v1/';
const read = async path => {
  const response = await fetch(base + path, { headers: { authorization: 'Bearer ' + process.env.GLOBALSTACK_GRADER_TOKEN } });
  if (response.status !== 200) throw new Error(path + ' answered ' + response.status);
  return response.json();
};
const unauthenticated = (await fetch(base + 'summary')).status;
const pages = [];
for (let after = 0; after !== null;) {
  const page = await read('activity?limit=1000&after=' + after);
  pages.push(page);
  after = page.nextAfter;
}
console.log(JSON.stringify({ unauthenticated, resources: await read('resources'), summary: await read('summary'), pages }));
`;

async function profile(options) {
  const runId = randomBytes(4).toString('hex');
  const names = { network: `gs-sandbox-${runId}-net`, emulator: `gs-sandbox-${runId}-emulator`, client: `gs-sandbox-${runId}-client` };
  const token = randomBytes(32).toString('hex');
  const created = { containers: [], networks: [] };
  const steps = [], findings = [];
  const step = (name, ok, detail) => { steps.push({ step: name, ok: Boolean(ok), ...(detail ? { detail: String(detail) } : {}) }); return Boolean(ok); };
  const report = {
    schema: 1, generatedAt: new Date().toISOString(), ok: false,
    image: { reference: options.image, id: null, sizeBytes: null, user: null },
    runtime: options.runtime ?? 'engine default',
    host: { description: `${cpus().length} vCPU, ${Math.round(totalmem() / 1024 ** 3)} GiB, ${process.platform} ${process.arch}`, dockerVersion: null },
    limits: { memory: options.memory, cpus: String(options.cpus), pidsLimit: options.pidsLimit },
    thresholds: { maxStartupMs: options.maxStartupMs, maxMemoryMib: options.maxMemoryMib },
    dockerRun: emulatorRunArgs({ options, name: 'gs-sandbox-emulator', network: 'gs-sandbox-net' }),
    tmpfs: tmpfsMounts.map(mount => ({ ...mount })),
    startup: { ms: null, probe: null },
    memory: { idleBytes: null, postWorkloadBytes: null, peakSampledBytes: null, cgroupPeakBytes: null },
    process: null, network: null, steps, thresholdFailures: [], findings,
  };

  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    for (const name of created.containers) await docker(['rm', '--force', '--volumes', name]);
    for (const name of created.networks) await docker(['network', 'rm', name]);
  };
  const onSignal = signal => { cleanup().finally(() => process.exit(signal === 'SIGINT' ? 130 : 143)); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  const samples = [];
  const sampleMemory = async () => {
    const bytes = parseMemoryUsage((await docker(['stats', '--no-stream', '--format', '{{.MemUsage}}', names.emulator])).stdout);
    if (bytes !== null) samples.push(bytes);
    return bytes;
  };

  try {
    report.host.dockerVersion = (await docker(['version', '--format', '{{.Server.Version}}'])).stdout.trim() || null;
    const image = await docker(['image', 'inspect', '--format', '{{json .}}', options.image]);
    if (!step('the image is in the local image store', image.code === 0, image.code === 0 ? null : 'docker image inspect failed; this check never pulls')) return report;
    const inspected = JSON.parse(image.stdout);
    report.image = { reference: options.image, id: inspected.Id, sizeBytes: inspected.Size, user: inspected.Config?.User ?? '' };
    const user = options.user ?? report.image.user;
    step('the container user is not root', user && !/^(root|0)(:|$)/.test(user), user ? `user ${user}` : 'the image declares no USER, so it runs as root');

    const network = await docker(['network', 'create', '--internal', '--opt', 'com.docker.network.bridge.gateway_mode_ipv4=isolated', '--label', 'io.globalstack.sandbox-profile=1', names.network]);
    if (network.code === 0) created.networks.push(names.network);
    if (!step('create an internal network without egress', network.code === 0, network.stderr.trim())) return report;

    const startedAt = Date.now();
    created.containers.push(names.emulator);
    const started = await docker(emulatorRunArgs({ options, name: names.emulator, network: names.network }), { env: { GLOBALSTACK_GRADER_TOKEN: token } });
    if (!step('start the emulator under the profile', started.code === 0, started.stderr.trim())) return report;

    const address = (await docker(['inspect', '--format', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', names.emulator])).stdout.trim();
    let probe = address ? 'host to container address' : 'docker exec', execProbes = 0, healthy = null;
    const probeScript = "fetch('http://127.0.0.1:4770/_globalstack/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))";
    while (Date.now() - startedAt < options.startTimeoutMs) {
      if (probe === 'docker exec') {
        execProbes += 1;
        if ((await docker(['exec', names.emulator, 'node', '-e', probeScript])).code === 0) { healthy = Date.now(); break; }
      } else {
        try {
          const response = await fetch(`http://${address}:4770/_globalstack/health`, { signal: AbortSignal.timeout(1000) });
          if (response.ok && (await response.json()).status === 'ok') { healthy = Date.now(); break; }
        } catch (error) {
          // A refused connection means the listener is not up yet. Anything else means the host has no route to the container.
          if (error.cause?.code !== 'ECONNREFUSED' && Date.now() - startedAt > 5000) probe = 'docker exec';
        }
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    report.startup = { ms: healthy === null ? null : healthy - startedAt, probe };
    if (!step('the health route /_globalstack/health answers', healthy !== null,
      healthy === null ? `no healthy answer in ${options.startTimeoutMs} ms` : `${healthy - startedAt} ms after docker run was called`)) {
      findings.push(`Emulator log: ${(await docker(['logs', '--tail', '40', names.emulator])).stderr.trim().slice(0, 2000)}`);
      return report;
    }

    await new Promise(resolve => setTimeout(resolve, options.settleMs));
    report.memory.idleBytes = await sampleMemory();

    let sampling = true;
    const sampler = (async () => { while (sampling) await sampleMemory(); })();
    const workloadSource = await readFile(new URL('./sandbox-workload.mjs', import.meta.url), 'utf8');
    created.containers.push(names.client);
    const workload = await docker(clientRunArgs({ options, name: names.client, network: names.network, emulator: names.emulator, runId }), { input: workloadSource });
    sampling = false;
    await sampler;
    const workloadSteps = workload.stdout.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
    for (const result of workloadSteps) step(`client: ${result.step}`, result.ok, result.detail);
    step('the client workload ran to the end', workload.code === 0 && workloadSteps.length > 0, workload.code === 0 ? `${workloadSteps.length} steps` : workload.stderr.trim().slice(0, 500));

    report.memory.postWorkloadBytes = await sampleMemory();
    report.memory.peakSampledBytes = samples.length ? Math.max(...samples) : null;

    const inside = await docker(['exec', names.emulator, 'sh', '-c',
      'cat /proc/1/status; echo ==; cat /proc/net/snmp; echo ==; ls -A /tmp; echo ==; cat /sys/fs/cgroup/memory.peak 2>/dev/null; echo ==; touch /opt/globalstack/.sandbox-probe 2>&1; echo "exit $?"']);
    const [statusText = '', snmpText = '', tmpText = '', peakText = '', touchText = ''] = inside.stdout.split('\n==\n');
    report.process = parseProcessStatus(statusText);
    report.network = parseNetCounters(snmpText);
    report.tmpfs[0].entries = tmpText.split('\n').filter(Boolean);
    report.memory.cgroupPeakBytes = /^\d+$/.test(peakText.trim()) ? Number(peakText.trim()) : null;
    const container = JSON.parse((await docker(['inspect', '--format', '{{json .}}', names.emulator])).stdout || '{}');
    step('the emulator process is not root', report.process && report.process.uid !== 0, report.process ? `uid ${report.process.uid}` : 'could not read /proc/1/status');
    step('the emulator process holds no capabilities', report.process && /^0+$/.test(report.process.effectiveCapabilities), report.process ? `CapEff ${report.process.effectiveCapabilities}` : null);
    step('no-new-privileges is set', report.process?.noNewPrivileges !== false && container.HostConfig?.SecurityOpt?.includes('no-new-privileges'),
      report.process?.noNewPrivileges === null ? 'set in the container configuration; the kernel field is not exposed by this runtime' : null);
    step('the root file system is read-only', container.HostConfig?.ReadonlyRootfs === true && !/exit 0\s*$/.test(touchText), touchText.trim().split('\n')[0]);
    const mounts = (container.Mounts ?? []).map(mount => mount.Source ?? mount.Destination);
    step('no Docker socket and no host path is mounted', mounts.length === 0, mounts.length ? mounts.join(', ') : null);
    step('the emulator made no outbound connection attempt', report.network && report.network.tcpActiveOpens === execProbes && report.network.udpOutDatagrams === 0,
      report.network ? `TCP active opens ${report.network.tcpActiveOpens}${execProbes ? ` (${execProbes} loopback health probes)` : ''}, UDP datagrams sent ${report.network.udpOutDatagrams}, connections accepted ${report.network.tcpPassiveOpens}`
        : 'could not read /proc/net/snmp in the emulator container');

    const logs = await docker(['logs', names.emulator]);
    const logText = `${logs.stdout}\n${logs.stderr}`;
    const logProblems = logText.split('\n').filter(line => /not started|EROFS|EACCES|EPERM|ENETUNREACH|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT/.test(line));
    step('the emulator log shows no failed listener, write or connection', logProblems.length === 0, logProblems.slice(0, 3).join(' / ').slice(0, 500));

    const graded = await docker(['exec', '--interactive', '--env', 'GLOBALSTACK_GRADER_TOKEN', '--env', `GRADER_PORT=${options.graderPort}`, names.emulator, 'node', '--input-type=module', '-'],
      { env: { GLOBALSTACK_GRADER_TOKEN: token }, input: graderReader });
    if (step('read the grader routes inside the emulator container', graded.code === 0, graded.stderr.trim().slice(0, 500))) {
      const grader = JSON.parse(graded.stdout);
      step('the grader refuses a request without the token', grader.unauthenticated === 401, `status ${grader.unauthenticated}`);
      const types = new Set(grader.resources.value.filter(resource => resource.id.toLowerCase().includes(`rg-sandbox-${runId}`)).map(resource => resource.type));
      const expected = ['Microsoft.Storage/storageAccounts', 'Microsoft.KeyVault/vaults', 'Microsoft.ManagedIdentity/userAssignedIdentities',
        'Microsoft.Network/virtualNetworks', 'Microsoft.AppConfiguration/configurationStores', 'Microsoft.OperationalInsights/workspaces'];
      const missing = expected.filter(type => !types.has(type));
      step('the grader lists the resources the client created', missing.length === 0, missing.length ? `missing ${missing.join(', ')}` : `${grader.resources.count} stored resources`);
      const entries = grader.pages.flatMap(page => page.entries);
      const listeners = new Set(entries.filter(entry => entry.status >= 200 && entry.status < 300).map(entry => entry.listener));
      const unseen = ['arm', 'blob', 'keyVault'].filter(listener => !listeners.has(listener));
      step('the grader activity holds the client requests on the management, blob and Key Vault listeners', unseen.length === 0 && grader.pages[0].dropped === 0,
        unseen.length ? `no successful request on ${unseen.join(', ')}` : `${entries.length} entries`);
      const chain = verifyActivity(grader.pages);
      step('the activity hash chain verifies', chain.ok && chain.head === grader.summary.activity.head, chain.ok ? `${chain.count} entries, head ${chain.head.slice(0, 12)}` : chain.reason);
      step('Docker workloads are off', grader.summary.features.dockerWorkloads === false);
    }

    const state = JSON.parse((await docker(['inspect', '--format', '{{json .State}}', names.emulator])).stdout || '{}');
    step('the emulator is still running and was not stopped for memory', state.Running === true && state.OOMKilled === false, `running ${state.Running}, OOM killed ${state.OOMKilled}`);
    return report;
  } catch (error) {
    step('the check ran without an internal error', false, error.stack ?? error.message);
    return report;
  } finally {
    await cleanup();
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    const left = (await docker(['ps', '--all', '--filter', `name=gs-sandbox-${runId}-`, '--format', '{{.Names}}'])).stdout.trim();
    const leftNetworks = (await docker(['network', 'ls', '--filter', `name=gs-sandbox-${runId}-`, '--format', '{{.Name}}'])).stdout.trim();
    step('containers and network of this run are removed', !left && !leftNetworks, [left, leftNetworks].filter(Boolean).join(', '));
    report.thresholdFailures = thresholdFailures({ startupMs: report.startup.ms, memory: report.memory, thresholds: report.thresholds });
    report.ok = reportPassed(report);
  }
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`${error.message}\n\n${usage}`);
    process.exit(2);
  }
  if (options.help) { console.log(usage); return; }
  const report = await profile(options);
  const directory = resolve(options.output);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(join(directory, 'report.md'), renderMarkdown(report));
  for (const step of report.steps) console.log(`${step.ok ? 'PASS' : 'FAIL'}  ${step.step}${step.detail ? `  (${step.detail})` : ''}`);
  for (const failure of report.thresholdFailures) console.log(`FAIL  ${failure}`);
  console.log(`startup ${report.startup.ms} ms, idle ${mibText(report.memory.idleBytes)}, after workload ${mibText(report.memory.postWorkloadBytes)}, image ${mibText(report.image.sizeBytes)}`);
  console.log(`${report.ok ? 'PASS' : 'FAIL'}: report written to ${join(options.output, 'report.md')}`);
  process.exit(report.ok ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
