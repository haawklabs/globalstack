import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import {
  clientEnvironment, clientRunArgs, defaults, emulatorRunArgs, parseArgs, parseMemoryUsage, parseNetCounters, parseProcessStatus,
  renderMarkdown, reportPassed, thresholdFailures, tmpfsMounts, verifyActivity,
} from '../evaluation/sandbox-profile.mjs';
import { clientPackage, sharedKey } from '../evaluation/sandbox-workload.mjs';
import { containerClientSetup } from '../../apps/emulator/cli.mjs';
import { localIdentity } from '../../packages/azure-control-plane/src/server-support.mjs';

const read = path => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

function activity(count, { chainId = '0b3c8f0e-5a51-4d0c-9a39-0c1f1f6f2f10', pageSize = count } = {}) {
  const genesis = createHash('sha256').update(`globalstack-grader-activity:${chainId}`).digest('hex');
  let hash = genesis;
  const entries = Array.from({ length: count }, (_, index) => {
    const entry = { seq: index + 1, time: '2026-12-11T11:56:21.790Z', listener: index % 2 ? 'blob' : 'arm', method: 'GET', path: `/item/${index}`, status: 200,
      durationMs: 1, operation: null, resourceId: null, principal: { kind: 'bearer' } };
    hash = createHash('sha256').update(hash + JSON.stringify(entry)).digest('hex');
    return { ...entry, hash };
  });
  const pages = [];
  for (let start = 0; start < count || pages.length === 0; start += pageSize) {
    const slice = entries.slice(start, start + pageSize);
    pages.push({ chainId, genesis, head: hash, count, dropped: 0, lastDroppedHash: null, previousHash: start === 0 ? genesis : entries[start - 1].hash,
      entries: slice, nextAfter: start + pageSize < count ? slice.at(-1).seq : null });
  }
  return pages;
}

test('arguments: defaults, both flag forms and rejected input', () => {
  const plain = parseArgs(['example/image:1']);
  assert.equal(plain.image, 'example/image:1');
  assert.equal(plain.memory, '512m');
  assert.equal(plain.cpus, '1');
  assert.equal(plain.maxStartupMs, defaults.maxStartupMs);
  assert.equal(plain.runtime, null);
  const set = parseArgs(['--runtime', 'runsc', '--memory=1g', '--cpus', '0.5', '--pids-limit=64', '--max-startup-ms', '900', '--max-memory-mib=80', '--image', 'a:b', '--output=out']);
  assert.deepEqual([set.runtime, set.memory, set.cpus, set.pidsLimit, set.maxStartupMs, set.maxMemoryMib, set.image, set.output], ['runsc', '1g', '0.5', 64, 900, 80, 'a:b', 'out']);
  assert.equal(parseArgs(['--help']).help, true);
  assert.throws(() => parseArgs([]), /image reference is required/);
  assert.throws(() => parseArgs(['a', 'b']), /Unexpected argument b/);
  assert.throws(() => parseArgs(['a', '--nope']), /Unknown option --nope/);
  assert.throws(() => parseArgs(['a', '--memory']), /needs a value/);
  assert.throws(() => parseArgs(['a', '--memory', 'lots']), /--memory/);
  assert.throws(() => parseArgs(['a', '--cpus', '0']), /--cpus/);
  assert.throws(() => parseArgs(['a', '--max-startup-ms', 'soon']), /maxStartupMs/);
  assert.throws(() => parseArgs(['a', '--user', '0:0']), /must not be root/);
});

test('the emulator runs with every flag of the profile and never with a socket, a published port or the token value', () => {
  const options = parseArgs(['example/image:1', '--runtime', 'runsc']);
  const args = emulatorRunArgs({ options, name: 'gs-sandbox-x-emulator', network: 'gs-sandbox-x-net' });
  const text = args.join(' ');
  for (const flag of ['--read-only', '--cap-drop ALL', '--security-opt no-new-privileges', '--memory 512m', '--cpus 1', '--pids-limit 256',
    '--network gs-sandbox-x-net', '--runtime runsc', '--tmpfs /tmp:rw,noexec,nosuid,nodev,size=16m', '--env GLOBALSTACK_GRADER_TOKEN example/image:1',
    '--env GLOBALSTACK_TLS_PORT=4771', '--env GLOBALSTACK_TLS_DIR=/tmp/globalstack-tls', '--env GLOBALSTACK_AZURE_PROXY=strict']) {
    assert.ok(text.includes(flag), `missing ${flag}`);
  }
  assert.equal(args.at(-1), 'example/image:1');
  assert.doesNotMatch(text, /docker\.sock|--privileged|--publish|(^| )-p |--volume|(^| )-v |--cap-add|GLOBALSTACK_GRADER_HOST|DOCKER_WORKLOADS/);
  assert.equal(args.filter(arg => arg === '--tmpfs').length, tmpfsMounts.length);
  const client = clientRunArgs({ options, name: 'gs-sandbox-x-client', network: 'gs-sandbox-x-net', emulator: 'gs-sandbox-x-emulator', runId: 'x' }).join(' ');
  assert.match(client, /--read-only --tmpfs \S+ --cap-drop ALL --security-opt no-new-privileges/);
  assert.doesNotMatch(client, /GRADER_TOKEN|docker\.sock|--volume|ALL_PROXY/);
  assert.match(client, /--env HTTPS_PROXY=http:\/\/gs-sandbox-x-emulator:4770 /);
  assert.match(client, /_globalstack\/tls\/certificate.*&& exec node --input-type=module -$/);
});

test('--client-modules reaches the client container only, read-only and outside the packages of the image', () => {
  const options = parseArgs(['example/image:1', '--client-modules', 'node_modules']);
  const names = { network: 'gs-sandbox-x-net', emulator: 'gs-sandbox-x-emulator' };
  const client = clientRunArgs({ options, name: 'gs-sandbox-x-client', ...names, runId: 'x' });
  const mount = client[client.indexOf('--mount') + 1];
  assert.equal(mount, `type=bind,src=${resolve('node_modules')},dst=/client/node_modules,readonly`);
  assert.equal(client[client.indexOf('--workdir') + 1], '/client');
  assert.ok(client.includes('SANDBOX_CLIENT_MODULES=1'));
  assert.ok(client.indexOf('--workdir') < client.indexOf('example/image:1'));
  assert.doesNotMatch(emulatorRunArgs({ options, name: names.emulator, network: names.network }).join(' '), /--mount|node_modules|CLIENT_MODULES/);
  const plain = clientRunArgs({ options: parseArgs(['example/image:1']), name: 'gs-sandbox-x-client', ...names, runId: 'x' });
  assert.doesNotMatch(plain.join(' '), /--mount|--workdir|CLIENT_MODULES/);
});

test('a missing client package is an error when the client must bring it', async () => {
  assert.equal(typeof (await clientPackage('@azure/core-rest-pipeline', true)).createPipelineFromOptions, 'function');
  await assert.rejects(clientPackage('@globalstack/not-installed', true), { code: 'ERR_MODULE_NOT_FOUND' });
  assert.equal(await clientPackage('@globalstack/not-installed', false), null);
});

test('the client gets the variables that env --for-container prints, and the workload sets no proxy, certificate or verification option itself', () => {
  const printed = containerClientSetup({ host: 'emulator', port: 4770, identity: localIdentity });
  for (const [name, value] of Object.entries(clientEnvironment('emulator'))) assert.ok(printed.includes(`export ${name}='${value}'\n`) || printed.endsWith(`export ${name}='${value}'`), name);
  const workload = read('scripts/evaluation/sandbox-workload.mjs');
  assert.doesNotMatch(workload, /rejectUnauthorized|NODE_TLS_REJECT_UNAUTHORIZED|\bca:|servername|createConnection|agent:/);
  assert.match(workload, /azureHost \? \{ host: azureHost, port: 443 \}/);
});

test('measurement parsers', () => {
  assert.equal(parseMemoryUsage('59.49MiB / 512MiB\n'), Math.round(59.49 * 1024 ** 2));
  assert.equal(parseMemoryUsage('1.5GiB / 2GiB'), 1.5 * 1024 ** 3);
  assert.equal(parseMemoryUsage('812kB / 512MiB'), 812000);
  assert.equal(parseMemoryUsage(''), null);
  const snmp = ['Ip: Forwarding DefaultTTL', 'Ip: 2 64',
    'Tcp: RtoAlgorithm RtoMin RtoMax MaxConn ActiveOpens PassiveOpens AttemptFails', 'Tcp: 1 200 120000 -1 3 4 0',
    'Udp: InDatagrams NoPorts InErrors OutDatagrams', 'Udp: 0 0 0 2', ''].join('\n');
  assert.deepEqual(parseNetCounters(snmp), { tcpActiveOpens: 3, tcpPassiveOpens: 4, udpOutDatagrams: 2 });
  assert.equal(parseNetCounters('Tcp: ActiveOpens\n'), null);
  assert.deepEqual(parseProcessStatus('Name:\tnode\nUid:\t1000\t1000\t1000\t1000\nCapEff:\t0000000000000000\nNoNewPrivs:\t1\n'),
    { uid: 1000, effectiveCapabilities: '0000000000000000', noNewPrivileges: true });
  assert.equal(parseProcessStatus('Name:\tnode\nUid:\t0\t0\t0\t0\nCapEff:\t00000000a80425fb\n').noNewPrivileges, null);
  assert.equal(parseProcessStatus(''), null);
});

test('chain verification accepts an intact log in one or several pages', () => {
  assert.deepEqual(verifyActivity(activity(5)).ok, true);
  const paged = verifyActivity(activity(7, { pageSize: 3 }));
  assert.equal(paged.ok, true);
  assert.equal(paged.count, 7);
  assert.equal(verifyActivity(activity(0)).ok, true);
});

test('chain verification rejects an edit, a removal, a reordering, a truncation and a foreign page', () => {
  const edited = activity(5);
  edited[0].entries[2].status = 500;
  assert.match(verifyActivity(edited).reason, /hash mismatch at sequence 3/);
  const removed = activity(5);
  removed[0].entries.splice(2, 1);
  assert.match(verifyActivity(removed).reason, /sequence gap after 2/);
  const reordered = activity(5);
  reordered[0].entries.reverse();
  assert.equal(verifyActivity(reordered).ok, false);
  const truncated = activity(5);
  truncated[0].entries.pop();
  assert.match(verifyActivity(truncated).reason, /not the head/);
  const unfinished = activity(6, { pageSize: 3 }).slice(0, 1);
  assert.match(verifyActivity(unfinished).reason, /not the end of the log/);
  const mixed = [activity(6, { pageSize: 3 })[0], activity(6, { pageSize: 3, chainId: 'another' })[1]];
  assert.match(verifyActivity(mixed).reason, /chain ID changed/);
  const skipped = activity(9, { pageSize: 3 });
  assert.match(verifyActivity([skipped[0], skipped[2]]).reason, /does not continue/);
  const forged = activity(3);
  forged[0].genesis = forged[0].previousHash = 'f'.repeat(64);
  assert.match(verifyActivity(forged).reason, /genesis/);
  assert.equal(verifyActivity([]).ok, false);
});

test('thresholds: within, above and unmeasured', () => {
  const thresholds = { maxStartupMs: 4000, maxMemoryMib: 128 };
  const mib = 1024 ** 2;
  const memory = { idleBytes: 52 * mib, postWorkloadBytes: 57 * mib, peakSampledBytes: 57 * mib, cgroupPeakBytes: 300 * mib };
  assert.deepEqual(thresholdFailures({ startupMs: 1500, memory, thresholds }), []);
  assert.deepEqual(thresholdFailures({ startupMs: 4000, memory: { ...memory, idleBytes: 128 * mib }, thresholds }), []);
  assert.deepEqual(thresholdFailures({ startupMs: 4001, memory, thresholds }), ['startup took 4001 ms, above the threshold of 4000 ms']);
  assert.deepEqual(thresholdFailures({ startupMs: 1500, memory: { ...memory, postWorkloadBytes: 129 * mib }, thresholds }),
    ['post-workload memory was 129.0 MiB, above the threshold of 128 MiB']);
  assert.equal(thresholdFailures({ startupMs: null, memory: { idleBytes: null, postWorkloadBytes: null, peakSampledBytes: null }, thresholds }).length, 4);
});

function sampleReport(overrides = {}) {
  const options = parseArgs(['example/image:1']);
  return {
    ok: true, image: { reference: 'example/image:1', sizeBytes: 444394078, user: 'node' }, runtime: 'engine default',
    host: { description: '4 vCPU, 31 GiB, linux x64' }, limits: { memory: '512m', cpus: '1', pidsLimit: 256 },
    thresholds: { maxStartupMs: 4000, maxMemoryMib: 128 },
    dockerRun: emulatorRunArgs({ options, name: 'gs-sandbox-emulator', network: 'gs-sandbox-net' }),
    tmpfs: tmpfsMounts, startup: { ms: 1227, probe: 'host to container address' },
    memory: { idleBytes: 54504980, postWorkloadBytes: 58615398, peakSampledBytes: 58867057, cgroupPeakBytes: null },
    steps: [{ step: 'start the emulator under the profile', ok: true }, { step: 'client: create a | group', ok: true, detail: 'line one\nline two' }],
    thresholdFailures: [], findings: [], ...overrides,
  };
}

test('the report renders measurements, flags, writable paths and steps', () => {
  const text = renderMarkdown(sampleReport());
  assert.match(text, /Result: \*\*pass\*\*/);
  assert.match(text, /\| Startup, `docker run` to first healthy answer \| 1227 ms \| 4000 ms \|/);
  assert.match(text, /\| Memory, idle after start \| 52\.0 MiB \| 128 MiB \|/);
  assert.match(text, /\| Memory, cgroup peak including page cache \| not measured \|/);
  assert.match(text, /\| Image size \| 423\.8 MiB \|/);
  assert.match(text, /docker run --pull never --detach --name gs-sandbox-emulator --network gs-sandbox-net --read-only --tmpfs \/tmp:/);
  assert.match(text, /\| `\/tmp` \| tmpfs `rw,noexec,nosuid,nodev,size=16m` \|/);
  assert.match(text, /\| client: create a \\\| group \| pass \| line one line two \|/);
  assert.doesNotMatch(text, /Threshold failures|Findings/);
});

test('a failed step or threshold fails the report and is shown', () => {
  assert.equal(reportPassed(sampleReport()), true);
  assert.equal(reportPassed(sampleReport({ steps: [] })), false);
  const failedStep = sampleReport({ steps: [{ step: 'client: set and read a Key Vault secret', ok: false, detail: 'set secret answered 403' }] });
  assert.equal(reportPassed(failedStep), false);
  const failed = sampleReport({ ok: false, thresholdFailures: ['startup took 9000 ms, above the threshold of 4000 ms'], findings: ['Emulator log: none'] });
  assert.equal(reportPassed(failed), false);
  const text = renderMarkdown({ ...failed, steps: failedStep.steps });
  assert.match(text, /Result: \*\*fail\*\*/);
  assert.match(text, /\| client: set and read a Key Vault secret \| FAIL \| set secret answered 403 \|/);
  assert.match(text, /## Threshold failures\n\n- startup took 9000 ms/);
  assert.match(text, /## Findings\n\n- Emulator log: none/);
});

test('the workload signs Blob requests as Azure Shared Key defines', () => {
  const accountKey = Buffer.from('sandbox-profile-test-key').toString('base64');
  const headers = { 'x-ms-version': '2023-11-03', 'x-ms-date': 'Fri, 11 Dec 2026 12:00:00 GMT', 'x-ms-blob-type': 'BlockBlob', 'Content-Type': 'text/plain' };
  const stringToSign = ['PUT', '', '', '5', '', 'text/plain', '', '', '', '', '', '',
    'x-ms-blob-type:BlockBlob\nx-ms-date:Fri, 11 Dec 2026 12:00:00 GMT\nx-ms-version:2023-11-03\n/acct/data/a.txt\ncomp:metadata\nrestype:container'].join('\n');
  const expected = createHmac('sha256', Buffer.from(accountKey, 'base64')).update(stringToSign).digest('base64');
  assert.equal(sharedKey({ method: 'PUT', path: '/data/a.txt?restype=container&comp=metadata', headers, contentLength: 5, accountName: 'acct', accountKey }), `SharedKey acct:${expected}`);
});

test('the documented flags are the flags the script uses', () => {
  const page = read('docs/evaluation/sandbox-profile.md');
  const options = parseArgs(['"$IMAGE"']);
  const args = emulatorRunArgs({ options, name: 'globalstack', network: 'eval-net' });
  const block = /```bash\n(docker network create[\s\S]*?)```/.exec(page)?.[1].replace(/\\\n\s*/g, ' ');
  assert.ok(block, 'docs/evaluation/sandbox-profile.md has no docker run block');
  const documented = block.split('\n').find(line => line.startsWith('docker run')).split(/\s+/).slice(1);
  assert.deepEqual(documented, args);
  assert.match(block, /^docker network create --internal --opt com\.docker\.network\.bridge\.gateway_mode_ipv4=isolated eval-net$/m);
});

test('the workflow follows the repository conventions and runs the script on the image it builds', () => {
  const workflow = parse(read('.github/workflows/sandbox-profile.yml'));
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.equal(workflow.concurrency['cancel-in-progress'], true);
  // A newer commit replaces a pull request run. Each commit on main keeps its own run.
  assert.ok(workflow.concurrency.group.endsWith("${{ github.event_name == 'pull_request' && github.ref || github.sha }}"));
  assert.ok(parse(read('.github/workflows/native-smoke.yml')).concurrency.group.endsWith("${{ github.event_name == 'pull_request' && github.ref || github.sha }}"));
  const pins = new Set([...read('.github/workflows/ci.yml').matchAll(/uses: (\S+@[0-9a-f]{40})/g), ...read('.github/workflows/release.yml').matchAll(/uses: (\S+@[0-9a-f]{40})/g)].map(match => match[1]));
  for (const job of Object.values(workflow.jobs)) {
    assert.ok(job['timeout-minutes'] > 0);
    assert.equal(job.permissions, undefined);
    for (const step of job.steps.filter(step => step.uses)) {
      assert.ok(pins.has(step.uses), `${step.uses} is not pinned as in ci.yml or release.yml`);
      if (step.uses.startsWith('actions/checkout@')) assert.equal(step.with['persist-credentials'], false);
    }
    const commands = job.steps.map(step => step.run ?? '').join('\n');
    assert.match(commands, /docker build .*-f templates\/emulator\/Dockerfile/);
    assert.match(commands, /node scripts\/evaluation\/sandbox-profile\.mjs/);
    assert.match(commands, /npm ci --ignore-scripts --prefix scripts\/evaluation\/sandbox-client\nnode --test scripts\/evaluation\/sandbox-client\/install\.test\.mjs\n[\s\S]*sandbox-profile\.mjs \S+ --client-modules scripts\/evaluation\/sandbox-client\/node_modules /);
    assert.match(commands, /report\.md >> "\$GITHUB_STEP_SUMMARY"/);
  }
});
