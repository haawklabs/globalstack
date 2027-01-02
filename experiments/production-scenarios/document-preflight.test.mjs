import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { HostPolicyError } from '../../packages/azure-data-plane/src/bridge-policy.mjs';
import { assertWorkloadRunning, checkDocumentPrerequisites, documentMinFreeGiB, documentTenant, failureText } from './document-preflight.mjs';
import { scenarioImages } from './regression/images.mjs';
import { documentProfiles } from './regression/scenarios.mjs';
import { brokerClientCompileArgs, withoutJavaOptions } from './service-bus-durable-native-backend.mjs';
import { safeRunFailure } from './run-failure.mjs';

const enabled = { GLOBALSTACK_ENABLE_DOCKER_WORKLOADS: '1' };
const jdk = (command, version = '21.0.2') => command === 'java' ? { stderr: `openjdk version "${version}" 2024-01-16\n` } : { stdout: `javac ${version}\n` };

async function check(env, { fail, bridge } = {}) {
  const commands = [], stages = [], bridges = [];
  let code;
  try {
    await checkDocumentPrerequisites({ env, enter: stage => stages.push(stage),
      checkBridge: async input => { bridges.push(input.platform); if (bridge) throw bridge; },
      execute: async (command, args) => {
        commands.push(command);
        if (command === fail) throw Object.assign(new Error('private-output'), { code: command === 'docker' ? 1 : 'ENOENT', stderr: 'Error response from daemon: No such image: x' });
        return jdk(command);
      } });
  } catch (error) { code = error.code; }
  return { code, commands, stages, bridges };
}

test('only the profiles with a durable queue need Java and the broker image', async () => {
  for (const [profile, queued] of [['core', true], ['faults', true], ['recovery', false]]) {
    const result = await check({ ...enabled, ...documentProfiles[profile] });
    assert.deepEqual(result.bridges, [true], profile);
    assert.deepEqual(result.commands, queued ? ['java', 'javac', 'docker'] : [], profile);
    assert.equal(result.code, undefined, profile);
  }
  assert.deepEqual((await check({ ...enabled, LOCAL_DOCUMENT_DLQ_REPLAY: 'true', LOCAL_DOCUMENT_SCANNER_OUTAGE: 'true' })).commands, ['java', 'javac', 'docker']);
});

test('each missing prerequisite has its own code and stops the later checks', async () => {
  const env = { ...enabled, ...documentProfiles.faults };
  for (const [fail, code] of [['java', 'DOCUMENT_JDK_REQUIRED'], ['javac', 'DOCUMENT_JDK_REQUIRED'], ['docker', 'DOCUMENT_BROKER_IMAGE_REQUIRED']]) {
    const result = await check(env, { fail });
    assert.equal(result.code, code);
    assert.equal(result.stages.at(-1), 'preflight-durable-queue');
  }
  for (const [bridge, code] of [[new HostPolicyError('WORKLOAD_POLICY_UNREADABLE'), 'WORKLOAD_POLICY_UNREADABLE'],
    [new Error('private-output'), 'WORKLOAD_DOCKER_UNAVAILABLE']]) {
    assert.deepEqual(await check(env, { bridge }), { code, commands: [], stages: ['preflight-host-policy'], bridges: [true] });
  }
  assert.deepEqual(await check(documentProfiles.faults), { code: 'DOCUMENT_DOCKER_WORKLOADS_DISABLED', commands: [],
    stages: ['preflight-host-policy'], bridges: [] });
});

test('failure texts are fixed and an unknown code is only named', () => {
  assert.match(failureText({ stage: 'preflight-host-policy', code: 'WORKLOAD_CGROUP_REQUIRED' }), /^stage preflight-host-policy \(WORKLOAD_CGROUP_REQUIRED\): .*\/sys\/fs\/cgroup\/globalstack/);
  for (const code of ['ERR_ASSERTION', 'toString']) assert.equal(failureText({ stage: 'open-ingress', code }), `stage open-ingress (${code})`);
  assert.equal(failureText({ stage: 'open-ingress' }), 'stage open-ingress');
});

test('an interruption has one failure message', async () => {
  const source = await readFile(new URL('./document-preflight.mjs', import.meta.url), 'utf8');
  assert.equal([...source.matchAll(/^\s*DOCUMENT_RUN_STOPPED:/gm)].length, 1);
  assert.equal(failureText({ code: 'DOCUMENT_RUN_STOPPED' }), 'stage unknown (DOCUMENT_RUN_STOPPED): The document run was interrupted.');
});

test('an app that stopped or never got ready names the setting that keeps its output', async () => {
  for (const code of ['CONTAINER_APP_EXITED', 'CONTAINER_APP_NOT_READY']) assert.match(failureText({ code }), /LOCAL_DOCUMENT_CAPTURE_LOGS=true .*runtime-logs\.private/);
  const runner = await readFile(new URL('./document-combined-local.mjs', import.meta.url), 'utf8');
  assert.match(runner, /captureRuntimeLogs: process\.env\.LOCAL_DOCUMENT_CAPTURE_LOGS === 'true'/);
});

test('a workload that failed to start keeps its recognized code and private cause', () => {
  const secret = randomBytes(12).toString('hex');
  const lifecycle = cause => ({ status: () => 'failed', error: () => secret, failure: () => cause });
  const run = cause => {
    try { assertWorkloadRunning(lifecycle(cause), '/sites/scanner'); }
    catch (error) { return { error, report: safeRunFailure(error, 'native-settlement-scanner-app') }; }
    assert.fail('expected a failure');
  };
  const cause = Object.assign(new Error(secret), { code: 'CONTAINER_APP_NOT_READY' });
  const known = run(cause);
  assert.equal(known.report.code, 'CONTAINER_APP_NOT_READY');
  assert.equal(known.error.cause, cause);
  assert.match(known.error.message, /scanner/);
  assert.ok(!JSON.stringify(known.report).includes(secret));
  assert.equal(run(Object.assign(new Error(secret), { code: 'UNLISTED' })).report.code, 'ERR_ASSERTION');
  assert.equal(run(null).report.code, 'ERR_ASSERTION');
  assert.doesNotThrow(() => assertWorkloadRunning({ status: () => 'running' }, '/sites/scanner'));
});

// The real entry points, with a docker command that only records its calls.
async function entryPoint(t, script, args = [], env = {}, { preload, tools = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'gs-preflight-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls = join(root, 'docker.log');
  await writeFile(calls, '');
  for (const [name, body] of Object.entries({ docker: `echo "$1" >> "${calls}"`, ...tools })) {
    if (body === null) continue;
    await writeFile(join(root, name), `#!/bin/sh\n${body}\n`);
    await chmod(join(root, name), 0o755);
  }
  if (preload) await writeFile(join(root, 'preload.mjs'), preload);
  const result = spawnSync(process.execPath, [...(preload ? ['--import', join(root, 'preload.mjs')] : []), fileURLToPath(new URL(script, import.meta.url)), ...args.map(value => value.replace('ROOT', root))], {
    encoding: 'utf8', timeout: 60000,
    env: { PATH: root, GLOBALSTACK_WORKLOAD_GATEWAY: 'invalid', GITHUB_STEP_SUMMARY: join(root, 'summary.md'),
      LOCAL_COMBINED_RUN_DIR: join(root, 'run'), ...env },
  });
  const json = async path => JSON.parse(await readFile(join(root, path), 'utf8'));
  return { root, result, json, docker: async () => (await readFile(calls, 'utf8')).split('\n').filter(Boolean) };
}

const inGroup = `import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const readFile = fs.readFile;
fs.readFile = async (path, ...rest) => path === '/proc/self/cgroup' ? '0::/globalstack' : readFile(path, ...rest);
syncBuiltinESMExports();
`;
const linux = { skip: process.platform !== 'linux' && 'the gate runs on Linux' };

test('the gate refuses an unprepared host before it builds or starts anything', linux, async t => {
  const baseline = new URL('./regression/baseline.json', import.meta.url);
  const before = await readFile(baseline, 'utf8');
  const run = await entryPoint(t, './regression/run.mjs', ['--only=document-faults,financial', '--out=ROOT/out', '--update-baseline']);
  assert.equal(run.result.status, 1, run.result.stderr);
  const report = await run.json('out/regression-report.json');
  assert.equal(report.ok, false);
  assert.deepEqual(report.scenarios, {});
  const { message, ...failure } = report.preflightFailure;
  assert.deepEqual(failure, { stage: 'preflight-host-policy', name: 'HostPolicyError', code: 'WORKLOAD_HOST_INVALID', scenarios: ['document-faults'] });
  assert.match(message, /^document-faults failed at stage preflight-host-policy \(WORKLOAD_HOST_INVALID\): Managed workloads require/);
  assert.match(await readFile(join(run.root, 'summary.md'), 'utf8'), /No scenario was started[\s\S]*document-faults failed at stage preflight-host-policy \(WORKLOAD_HOST_INVALID\)/);
  assert.match(run.result.stderr, /WORKLOAD_HOST_INVALID/);
  assert.deepEqual(await run.docker(), ['info']);
  await assert.rejects(stat(join(run.root, 'out/document-faults')), { code: 'ENOENT' });
  assert.equal(await readFile(baseline, 'utf8'), before);
});

test('the direct runner records a refused host before any Docker or image work', linux, async t => {
  const run = await entryPoint(t, './document-combined-local.mjs', [], enabled);
  assert.equal(run.result.status, 1, run.result.stderr);
  const evidence = await run.json('run/result.json');
  assert.equal(evidence.failure.stage, 'preflight-host-policy');
  assert.equal(evidence.failure.code, 'WORKLOAD_HOST_INVALID');
  assert.equal(evidence.cleanupError, undefined);
  assert.equal(evidence.nativeCleanupError, undefined);
  assert.match(run.result.stderr, /failed at stage preflight-host-policy \(WORKLOAD_HOST_INVALID\)/);
  assert.deepEqual(await run.docker(), []);
});

test('only an answer that the broker image is absent asks for a pull', async () => {
  const inspect = async stderr => checkDocumentPrerequisites({ env: { ...enabled, ...documentProfiles.faults }, checkBridge: async () => {},
    execute: async command => { if (command === 'docker') throw Object.assign(new Error('failed'), { stderr }); return jdk(command); } }).then(() => null, error => error.code);
  assert.equal(await inspect('Error: No such image: apache/artemis'), 'DOCUMENT_BROKER_IMAGE_REQUIRED');
  assert.equal(await inspect('Cannot connect to the Docker daemon. Is it running?'), 'WORKLOAD_DOCKER_UNAVAILABLE');
  assert.equal(await inspect(''), 'WORKLOAD_DOCKER_UNAVAILABLE', 'a timeout has no answer');
});

test('profiles with the queue broker need its larger disk floor', () => {
  assert.deepEqual(['core', 'faults', 'recovery'].map(name => documentMinFreeGiB(documentProfiles[name])), [41, 41, 40]);
  assert.deepEqual(['60', '2', ''].map(value => documentMinFreeGiB({ ...documentProfiles.faults, GLOBALSTACK_MIN_FREE_DISK_GIB: value })), [60, 41, 41]);
});

// Replaces the free space that statfs reports: plenty for the first calls, then none.
const diskPreload = roomy => `import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
let calls = 0;
fs.statfs = async () => ({ bsize: 1, bavail: ++calls <= ${roomy} ? 2 ** 50 : 0 });
syncBuiltinESMExports();
`;

test('the gate writes its report when Docker is missing or the disk is full', linux, async t => {
  for (const [options, stage, code] of [[{ tools: { docker: null } }, 'preflight-docker', 'WORKLOAD_DOCKER_UNAVAILABLE'],
    [{ preload: diskPreload(0) }, 'preflight-disk', 'SCENARIO_DISK_SPACE'], [{ preload: diskPreload(1) }, 'preflight-disk', 'SCENARIO_DISK_SPACE']]) {
    const run = await entryPoint(t, './regression/run.mjs', ['--only=financial', '--out=ROOT/out'], {}, options);
    assert.equal(run.result.status, 1, run.result.stderr);
    const { preflightFailure, ok } = await run.json('out/regression-report.json');
    assert.deepEqual([ok, preflightFailure.stage, preflightFailure.code, preflightFailure.scenarios], [false, stage, code, ['financial']]);
  }
});

test('a disk stop between scenarios fails the run and leaves the baseline alone', linux, async t => {
  const baseline = new URL('./regression/baseline.json', import.meta.url);
  const before = await stat(baseline);
  const run = await entryPoint(t, './regression/run.mjs', ['--only=financial', '--out=ROOT/out', '--update-baseline'], {}, { preload: diskPreload(2) });
  assert.match(run.result.stdout, /Stopping before financial/);
  assert.equal(run.result.status, 1, run.result.stdout);
  assert.equal((await stat(baseline)).mtimeMs, before.mtimeMs);
});

// Lets the real host check pass without a host policy, so that the later steps run.
const preparedHost = `import child from 'node:child_process';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { hostname } from 'node:os';
import { promisify } from 'node:util';
const table = \`table inet globalstack_workloads { chain input { type filter hook input priority filter - 10; policy accept;
  iifname "gsw-a-*" jump platform iifname "gsw-s-*" jump backend } chain platform { meta nfproto ipv4 meta l4proto tcp ct state established counter accept
  meta nfproto ipv4 ct state new tcp flags syn / syn,ack socket wildcard 0 socket cgroupv2 level 1 "globalstack" counter accept jump backend }
  chain backend { ct direction reply ct state established counter accept counter drop } }\`;
const execFile = () => { throw new Error('unexpected'); };
execFile[promisify.custom] = async (file, args) => ({ stdout: file !== 'docker' ? table : args[0] === 'context' ? 'unix:///var/run/docker.sock' : hostname() });
child.execFile = execFile;
const readFile = fs.readFile;
fs.readFile = async (path, ...rest) => path === '/proc/self/cgroup' ? '0::/globalstack' : readFile(path, ...rest);
fs.statfs = async () => ({ bsize: 1, bavail: 2 ** 50 });
crypto.subtle.generateKey = async () => { throw new Error('no keys'); };
syncBuiltinESMExports();
`;

test('the full application uses its own model endpoint even when one is inherited', linux, async t => {
  const root = await mkdtemp(join(tmpdir(), 'gs-model-endpoint-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const preload = `${preparedHost}
import { EventEmitter } from 'node:events';
import { Server } from 'node:http';
Server.prototype.listen = (port, host, ready) => {
  if (port !== 0 || host !== '127.0.0.1') throw new Error('Unexpected model listener');
  ready();
};
Server.prototype.address = () => ({ port: 12345 });
Server.prototype.close = done => done();
child.execFileSync = () => '';
child.spawn = (command, args, { env }) => {
  const runner = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
  fs.writeFile(env.LOCAL_COMBINED_RUN_DIR + '/model-url', env.GLOBALSTACK_LOCAL_MODELS_URL)
    .then(() => runner.emit('exit', 0, null));
  return runner;
};
syncBuiltinESMExports();
`;
  const setup = join(root, 'preload.mjs');
  await writeFile(setup, preload);
  const run = spawnSync(process.execPath, ['--import', setup, fileURLToPath(new URL('./regression/run.mjs', import.meta.url)),
    '--only=full-application', `--out=${root}`], { timeout: 5000, stdio: 'ignore',
    env: { PATH: '', GLOBALSTACK_WORKLOAD_GATEWAY: 'verify', GLOBALSTACK_LOCAL_MODELS_URL: 'https://models.example.invalid' } });
  assert.ifError(run.error);
  assert.equal(await readFile(join(root, 'full-application/model-url'), 'utf8'), 'http://127.0.0.1:12345');
});

test('the direct runner names the metadata and the key step', linux, async t => {
  for (const [git, stage] of [[null, 'run-metadata'], ['echo 0', 'signing-keys']]) {
    const run = await entryPoint(t, './document-combined-local.mjs', [], { ...enabled, GLOBALSTACK_WORKLOAD_GATEWAY: 'verify' },
      { preload: preparedHost, tools: { git } });
    assert.equal((await run.json('run/result.json')).failure.stage, stage, run.result.stderr);
  }
});

test('the second negative run of the workflow requires the missing table', async () => {
  const workflow = await readFile(new URL('../../.github/workflows/scenario-regression.yml', import.meta.url), 'utf8');
  assert.match(workflow, /refused WORKLOAD_POLICY_MISSING "\$RUNNER_TEMP\/refused-policy"/);
});

test('only a missing program asks for a JDK', async () => {
  for (const program of ['java', 'javac']) {
    const probe = async failure => checkDocumentPrerequisites({ env: { ...enabled, ...documentProfiles.faults }, checkBridge: async () => {},
      execute: async command => { if (command === program) throw Object.assign(new Error('failed'), failure); return jdk(command); } }).then(() => null, error => error.code);
    assert.equal(await probe({ code: 'ENOENT' }), 'DOCUMENT_JDK_REQUIRED');
    assert.equal(await probe({ killed: true, signal: 'SIGTERM' }), 'DOCUMENT_JAVA_CHECK_FAILED', 'a timeout');
    assert.equal(await probe({ code: 1 }), 'DOCUMENT_JAVA_CHECK_FAILED');
  }
});

test('the refusals that several causes share name none of them as the only one', () => {
  assert.match(failureText({ code: 'WORKLOAD_DOCKER_UNAVAILABLE' }), /command is installed.*daemon runs.*user can reach/);
  assert.match(failureText({ code: 'WORKLOAD_POLICY_UNREADABLE' }), /nft is installed.*read access/);
});

test('free space just below the floor never reads as the floor', linux, async t => {
  const preload = roomy => diskPreload(roomy).replace(': 0 });', ': 41 * 2 ** 30 - 1 });');
  const refused = await entryPoint(t, './regression/run.mjs', ['--only=financial', '--out=ROOT/out', '--min-free-gib=41'], {}, { preload: preload(0) });
  assert.equal((await refused.json('out/regression-report.json')).preflightFailure.freeGiB, 40.9);
  assert.match(refused.result.stderr, /40\.9 GiB free, 41 GiB needed/);
  const stopped = await entryPoint(t, './regression/run.mjs', ['--only=financial', '--out=ROOT/out', '--min-free-gib=41'], {}, { preload: preload(2) });
  assert.match(stopped.result.stdout, /Stopping before financial: .*40\.9 GiB free, 41 GiB needed/);
});

test('settings of the document queue leave the floor of other scenarios alone, the limit of the user does not', linux, async t => {
  const preload = diskPreload(2).replace('2 ** 50', '40.5 * 2 ** 30');
  const run = env => entryPoint(t, './regression/run.mjs', ['--only=financial', '--out=ROOT/out'], env, { preload });
  assert.match((await run({ LOCAL_DOCUMENT_FAILURE_QUEUE: 'true' })).result.stdout, /Stopping before financial: .* 0 GiB free, 40 GiB needed/);
  const limited = await run({ GLOBALSTACK_MIN_FREE_DISK_GIB: '60' });
  assert.equal((await limited.json('out/regression-report.json')).preflightFailure.code, 'SCENARIO_DISK_SPACE');
  assert.match(limited.result.stderr, /60 GiB needed/);
});

test('a stopped run says at the top of its summary which scenarios did not run', linux, async t => {
  const run = await entryPoint(t, './regression/run.mjs', ['--only=financial,insights', '--out=ROOT/out'], {}, { preload: diskPreload(2) });
  const { notRun, stopped: { message, ...stopped } } = await run.json('out/regression-report.json');
  assert.deepEqual(notRun, ['financial', 'insights']);
  assert.deepEqual(stopped, { stage: 'scenario-disk', name: 'Error', code: 'SCENARIO_DISK_SPACE', requiredGiB: 40, freeGiB: 0, scenarios: ['financial'] });
  const summary = await readFile(join(run.root, 'summary.md'), 'utf8');
  assert.match(summary, /^## Scenario regression gate\n\n\*\*Incomplete run\.\*\* Not run: financial, insights\.\n/);
  assert.ok(summary.includes(message), summary);
});

test('the documents give the floor of a full run', async () => {
  const floor = Math.max(...Object.values(documentProfiles).map(documentMinFreeGiB));
  for (const [path, sentence] of [['../../CONTRIBUTING.md', /The full container scenarios[^.]*\./], ['./README.md', /Keep at least[^.]*\./]]) {
    const [text] = sentence.exec(await readFile(new URL(path, import.meta.url), 'utf8'));
    assert.ok(text.includes(`${floor} GiB`), `${path}: ${text}`);
  }
});

test('every wrong setting has its own reason in both entry points', linux, async t => {
  for (const [env, code, setting] of [
    [{ LOCAL_DOCUMENT_DLQ_REPLAY: 'true' }, 'DOCUMENT_DLQ_REPLAY_INCOMPLETE', /LOCAL_DOCUMENT_SCANNER_OUTAGE=true/],
    [{ LOCAL_DOCUMENT_RESTART_REPLAY: 'true' }, 'DOCUMENT_RESTART_REPLAY_INCOMPLETE', /LOCAL_PUBLICATION_RECOVERY=true/],
    [{ LOCAL_DOCUMENT_ROLE_REQUIRED_ATTEMPT: '7' }, 'DOCUMENT_ROLE_ATTEMPT_INVALID', /0, 1 or 2/],
    [{ ARM_TENANT_ID: 'contoso' }, 'DOCUMENT_TENANT_INVALID', /GUID/],
    [{ AZURE_TENANT_ID: 'contoso' }, 'DOCUMENT_TENANT_INVALID', /AZURE_TENANT_ID/],
    [{ GLOBALSTACK_MIN_FREE_DISK_GIB: 'much' }, 'DOCUMENT_FREE_DISK_INVALID', /number of GiB/],
    [{ GLOBALSTACK_AZURE_SUBSCRIPTION_ID: 'other' }, 'DOCUMENT_SUBSCRIPTION_INVALID', /Unset/],
    [{ ARM_SUBSCRIPTION_ID: 'other' }, 'DOCUMENT_SUBSCRIPTION_INVALID', /ARM_SUBSCRIPTION_ID/],
    [{ AZURE_SUBSCRIPTION_ID: 'other' }, 'DOCUMENT_SUBSCRIPTION_INVALID', /AZURE_SUBSCRIPTION_ID/]]) {
    const run = await entryPoint(t, './document-combined-local.mjs', [], { ...enabled, ...env });
    const { failure } = await run.json('run/result.json');
    assert.deepEqual([failure.stage, failure.code], ['preflight-settings', code], run.result.stderr);
    assert.match(run.result.stderr, setting);
  }
  const gate = await entryPoint(t, './regression/run.mjs', ['--only=document-faults', '--out=ROOT/out'], { ARM_TENANT_ID: 'contoso' });
  assert.equal((await gate.json('out/regression-report.json')).preflightFailure.code, 'DOCUMENT_TENANT_INVALID');
  // A setting can fit one profile and break another, so the gate checks each of them.
  const mixed = await entryPoint(t, './regression/run.mjs', ['--only=document-core,document-faults', '--out=ROOT/out'], { LOCAL_DOCUMENT_AUTHORIZATION_ISOLATION: 'true' });
  const { preflightFailure } = await mixed.json('out/regression-report.json');
  assert.deepEqual([preflightFailure.code, preflightFailure.scenarios], ['DOCUMENT_AUTHORIZATION_ISOLATION_INCOMPLETE', ['document-faults']]);
});

test('every failure keeps its own private details, in the runner and in the gate', linux, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'gs-again-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const kept = async root => Promise.all((await readdir(join(root, 'failures.private'))).map(async name => JSON.parse(await readFile(join(root, 'failures.private', name), 'utf8'))));
  for (const env of [{ LOCAL_DOCUMENT_ROLE_REQUIRED_ATTEMPT: '7' }, {}]) await entryPoint(t, './document-combined-local.mjs', [], { ...enabled, ...env, LOCAL_COMBINED_RUN_DIR: folder });
  assert.deepEqual((await kept(folder)).map(item => item.failure.code).sort(), ['DOCUMENT_ROLE_ATTEMPT_INVALID', 'WORKLOAD_HOST_INVALID']);
  const gate = await entryPoint(t, './regression/run.mjs', ['--only=document-faults', '--out=ROOT/out'], { GLOBALSTACK_WORKLOAD_GATEWAY: 'verify' },
    { tools: { docker: '[ "$1" = info ] || { echo context-detail >&2; exit 1; }' }, preload: inGroup });
  const report = await readFile(join(gate.root, 'out/regression-report.json'), 'utf8');
  assert.equal(JSON.parse(report).preflightFailure.code, 'WORKLOAD_DOCKER_UNAVAILABLE', gate.result.stderr);
  assert.doesNotMatch(report + gate.result.stderr, /context-detail/);
  assert.match((await kept(join(gate.root, 'out')))[0].failure.cause.message, /context-detail/);
  const missing = await entryPoint(t, './regression/run.mjs', ['--only=financial', '--out=ROOT/out'], {}, { tools: { docker: null } });
  assert.equal((await kept(join(missing.root, 'out')))[0].failure.code, 'ENOENT');
});

test('java is checked with the environment in which the queue client runs it', async () => {
  const seen = {};
  await checkDocumentPrerequisites({ env: { ...enabled, ...documentProfiles.faults, PATH: '/jdk', JAVA_HOME: '/other' }, checkBridge: async () => {},
    execute: async (command, args, { env }) => { seen[command] = env; return jdk(command); } });
  assert.deepEqual(seen.java, { PATH: '/jdk', LANG: 'C.UTF-8' });
  assert.equal(seen.javac.JAVA_HOME, '/other', 'the compiler runs with the full environment');
});

test('every check runs in the folder of the scenario, for a PATH with relative entries', async () => {
  const folders = [];
  await checkDocumentPrerequisites({ env: { ...enabled, ...documentProfiles.faults }, cwd: '/scenario',
    checkBridge: async ({ execute }) => { await execute('docker', ['info'], { timeout: 1 }); },
    execute: async (command, args, { cwd }) => { folders.push(cwd); return jdk(command); } });
  assert.deepEqual(folders, Array(4).fill('/scenario'));
  assert.match(await readFile(new URL('./regression/run.mjs', import.meta.url), 'utf8'), /checkDocumentPrerequisites\(\{[^}]*cwd: scenarioRoot,/);
});

test('the scenario uses the tenant that the emulator uses', async () => {
  const names = ['GLOBALSTACK_AZURE_TENANT_ID', 'ARM_TENANT_ID', 'AZURE_TENANT_ID'], ids = names.map(() => crypto.randomUUID());
  for (const first of [0, 1, 2]) {
    const set = Object.fromEntries(names.map((name, index) => [name, ids[index]]).slice(first));
    const env = { PATH: process.env.PATH, ...set };
    const emulator = spawnSync(process.execPath, ['--input-type=module', '-e', `import { localIdentity } from '${new URL('../../packages/azure-control-plane/src/server-support.mjs', import.meta.url)}'; console.log(localIdentity.tenantId)`], { env, encoding: 'utf8' });
    assert.equal(documentTenant(env), ids[first]);
    assert.equal(emulator.stdout.trim(), ids[first], emulator.stderr);
  }
});

test('a wrong number is reported as such, not as a full disk or a timeout', linux, async t => {
  for (const argument of ['--min-free-gib=oops', '--min-free-gib=-1', '--min-free-gib=', '--timeout-minutes=oops', '--timeout-minutes=0']) {
    const run = await entryPoint(t, './regression/run.mjs', ['--only=financial', '--out=ROOT/out', argument]);
    assert.match(run.result.stderr, new RegExp(`${argument.split('=')[0]} must be a number`), argument);
    assert.equal(run.result.status, 1);
    assert.deepEqual(await run.docker(), []);
  }
});

test('the direct runner gives the reason for a full disk and for unusable fixtures', linux, async t => {
  const full = preparedHost.replace('bavail: 2 ** 50', 'bavail: 0');
  const broken = `${preparedHost}const read = fs.readFile;
fs.readFile = async (path, ...rest) => { if (String(path).endsWith('latency-fixtures.json')) throw new Error('unreadable'); return read(path, ...rest); };
syncBuiltinESMExports();
`;
  for (const [preload, stage, code] of [[full, 'preflight-disk', 'SCENARIO_DISK_SPACE'], [broken, 'preflight-fixtures', 'DOCUMENT_LATENCY_FIXTURES_INVALID']]) {
    const run = await entryPoint(t, './document-combined-local.mjs', [], { ...enabled, GLOBALSTACK_WORKLOAD_GATEWAY: 'verify', LOCAL_DOCUMENT_LATENCY: 'true' }, { preload });
    const { failure } = await run.json('run/result.json');
    assert.deepEqual([failure.stage, failure.code], [stage, code], run.result.stderr);
    assert.match(run.result.stderr, new RegExp(`\\(${code}\\): `));
  }
});

test('the workflow notices any document image that a refused run built', linux, async t => {
  const workflow = await readFile(new URL('../../.github/workflows/scenario-regression.yml', import.meta.url), 'utf8');
  const check = workflow.slice(workflow.indexOf('containers=$(docker ps -aq)'), workflow.indexOf('- name: Protect managed bridges', workflow.indexOf('containers=$(docker ps -aq)')));
  // A docker that has one image and matches the asked reference as a shell pattern.
  const run = image => spawnSync('/bin/bash', ['-ec', `docker() { if [ "$1" = images ]; then ref=\${!#}; ref=\${ref#reference=}; [[ '${image}' != $ref && '${image.split(':')[0]}' != $ref ]] || echo id; fi; }\n${check}`], { encoding: 'utf8' }).status;
  assert.equal(run('postgres:16-alpine'), 0);
  for (const { tag } of scenarioImages.document) assert.notEqual(run(tag), 0, tag);
});

test('the durable queue needs JDK 17 or later from both java and javac', async () => {
  const check = async (program, output) => checkDocumentPrerequisites({ env: { ...enabled, ...documentProfiles.faults }, checkBridge: async () => {},
    execute: async command => command === program ? output : jdk(command) }).then(() => null, error => error.code);
  for (const program of ['java', 'javac']) {
    for (const version of ['17', '17.0.10', '21-ea', '25.0.1']) assert.equal(await check(program, jdk(program, version)), null, version);
    for (const version of ['1.8.0_392', '11.0.2', '16']) assert.equal(await check(program, jdk(program, version)), 'DOCUMENT_JDK_TOO_OLD', version);
    assert.equal(await check(program, { stdout: 'unexpected' }), 'DOCUMENT_JAVA_CHECK_FAILED');
  }
  assert.equal(await check('java', { stderr: 'Picked up JAVA_TOOL_OPTIONS: -Xmx1g\njava version "1.8.0_392"\n' }), 'DOCUMENT_JDK_TOO_OLD');
});

const javac = Number(/^javac (\d+)/m.exec(spawnSync('javac', ['-version'], { encoding: 'utf8', env: withoutJavaOptions(process.env) }).stdout)?.[1]) >= 17;
test('a newer javac still writes broker client classes for the oldest accepted java', { skip: !javac && 'needs javac 17 or later' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'gs-javac-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'Probe.java'), 'class Probe {}\n');
  const result = spawnSync('javac', brokerClientCompileArgs(root, root, [join(root, 'Probe.java')]), { encoding: 'utf8',
    env: withoutJavaOptions({ ...process.env, JDK_JAVAC_OPTIONS: '-source 17 -target 17' }) });
  assert.equal(result.status, 0, result.stderr);
  assert.equal((await readFile(join(root, 'Probe.class'))).readUInt16BE(6), 61, 'class file version of Java 17');
});

test('an option text that Java echoes is not read as its version', async () => {
  for (const name of ['JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS', 'JDK_JAVAC_OPTIONS']) for (const [version, echoed, code] of [['21.0.2', '11', null], ['11.0.2', '21', 'DOCUMENT_JDK_TOO_OLD']]) {
    const env = { ...enabled, ...documentProfiles.faults, [name]: `-Dlabel='\njava version "${echoed}"\njavac ${echoed}\n'` };
    const result = await checkDocumentPrerequisites({ env, checkBridge: async () => {}, execute: async (command, args, options) => {
      const output = jdk(command, version);
      return options.env[name] ? { ...output, stderr: `Picked up ${name}: ${options.env[name]}\n${output.stderr ?? ''}` } : output;
    } }).then(() => null, error => error.code);
    assert.equal(result, code, `${name} ${version}`);
  }
});

const hostWithFree = bytes => preparedHost.replace('fs.statfs = async () => ({ bsize: 1, bavail: 2 ** 50 });',
  `let calls = 0;\nfs.statfs = async () => ({ bsize: 1, bavail: ${bytes} });`)
  .replace('execFile[promisify.custom] = async (file, args) => (', `execFile[promisify.custom] = async (file, args) => file === 'java' ? { stderr: 'openjdk version "21"' } : file === 'javac' ? { stdout: 'javac 21' } : (`);

test('a refusal for disk space names only the scenarios that need more', linux, async t => {
  for (const [args, scenarios, requiredGiB] of [[[], ['document-faults'], 41], [['--min-free-gib=42'], ['document-faults', 'financial'], 42]]) {
    const run = await entryPoint(t, './regression/run.mjs', ['--only=document-faults,financial', '--out=ROOT/out', ...args], { GLOBALSTACK_WORKLOAD_GATEWAY: 'verify' },
      { preload: hostWithFree('40.5 * 2 ** 30') });
    const { preflightFailure } = await run.json('out/regression-report.json');
    assert.deepEqual([preflightFailure.code, preflightFailure.scenarios, preflightFailure.requiredGiB], ['SCENARIO_DISK_SPACE', scenarios, requiredGiB], run.result.stderr);
  }
});

test('each scenario needs only its own disk floor, and a requested floor still wins', linux, async t => {
  // 45 GiB up to the first scenario, then 40.5 GiB. Scenario processes are replaced by empty ones.
  const preload = `${hostWithFree('(++calls <= 3 ? 45 : 40.5) * 2 ** 30')}
const spawn = child.spawn;
child.spawn = () => spawn(process.execPath, ['-e', ''], { stdio: ['ignore', 'pipe', 'pipe'] });
syncBuiltinESMExports();
`;
  const gate = args => entryPoint(t, './regression/run.mjs', ['--only=document-core,financial', '--out=ROOT/out', ...args],
    { GLOBALSTACK_WORKLOAD_GATEWAY: 'verify' }, { preload });
  const run = await gate([]);
  const report = await run.json('out/regression-report.json');
  assert.deepEqual(Object.keys(report.scenarios), ['document-core', 'financial'], run.result.stdout + run.result.stderr);
  const requested = await gate(['--min-free-gib=41']);
  assert.match(requested.result.stdout, /Stopping before financial: .*40\.5 GiB free, 41 GiB needed/);
});
