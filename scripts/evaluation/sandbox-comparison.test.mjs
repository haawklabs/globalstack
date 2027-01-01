import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as profile from './sandbox-profile.mjs';

const sdk = 'proxy: the Azure SDK for JavaScript HTTP pipeline reads the secret unmodified';
const clientId = 'sha256:' + 'c'.repeat(64);
const sample = {
  ok: true,
  image: { id: 'sha256:' + 'a'.repeat(64), sizeBytes: 300 },
  host: { description: 'Linux x64', dockerVersion: '29' },
  runtime: 'engine default',
  dockerRun: ['run', 'emulator'],
  startup: { ms: 1000 },
  memory: { idleBytes: 50, postWorkloadBytes: 55, peakSampledBytes: 60, cgroupPeakBytes: 70 },
  client: { id: clientId, args: ['run', '--mount', 'type=bind,src=<modules>,dst=/client/node_modules,readonly', clientId], modulesSha256: 'd'.repeat(64) },
  workload: { sha256: 'a'.repeat(64), ms: 1000, checks: [{ step: 'read', ok: true, skipped: false }, { step: sdk, ok: true, skipped: false }] },
};
const measurements = (version, entry = sample) => ({
  version, runner: 'ubuntu-24.04', cache: 'warm images, fresh containers', installedBytes: 100,
  reports: Array.from({ length: 3 }, (_, i) => ({
    ...entry, runId: (version === '0.1.10' ? 'a' : 'b').repeat(31) + i,
    image: { ...entry.image, version, id: 'sha256:' + (version === '0.1.10' ? 'a' : 'b').repeat(64) },
  })),
});

test('comparison requires complete measurements on the same workload and runner', () => {
  const baseline = measurements('0.1.10');
  const candidate = measurements('0.2.0');
  assert.equal(profile.compareProfiles(baseline, candidate).ok, true);
  assert.throws(() => profile.compareProfiles(baseline, {
    ...candidate, reports: candidate.reports.slice(0, 1),
  }), /Missing measurements/);
  for (const change of [{ installedBytes: null }, { reports: [] }, { runner: 'other' }, { cache: 'cold' }]) {
    assert.throws(() => profile.compareProfiles(baseline, { ...candidate, ...change }), /measurements|configuration/);
  }
  assert.throws(() => profile.compareProfiles(baseline, {
    ...candidate, reports: candidate.reports.map(report => ({ ...report, client: { sdk: '1.0.0' } })),
  }), /configuration/);
  assert.throws(() => profile.compareProfiles(baseline, {
    ...candidate, reports: candidate.reports.map(() => candidate.reports[0]),
  }), /fresh|measurements/);
  assert.throws(() => profile.compareProfiles(baseline, {
    ...candidate, reports: candidate.reports.map(report => ({ ...report, image: { ...report.image, id: baseline.reports[0].image.id } })),
  }), /image/i);
  assert.throws(() => profile.compareProfiles(baseline, {
    ...candidate, reports: candidate.reports.map(report => ({ ...report, image: { ...report.image, version: baseline.version } })),
  }), /release/i);
  for (const client of [{ ...sample.client, args: ['run', 'different'] },
                        { ...sample.client, modulesSha256: 'c'.repeat(64) }]) {
    assert.throws(() => profile.compareProfiles(baseline, {
      ...candidate, reports: candidate.reports.map(report => ({ ...report, client })),
    }), /configuration/);
  }
  const otherWorkload = { ...sample, workload: { ...sample.workload, sha256: 'b'.repeat(64) } };
  assert.throws(() => profile.compareProfiles(baseline, measurements('0.2.0', otherWorkload)), /configuration/);
  const slower = { ...sample, workload: { ...sample.workload, ms: 1300 } };
  assert.deepEqual(profile.compareProfiles(baseline, measurements('0.2.0', slower)).regressions, ['workloadMs']);
});

test('comparison checks input count before opening files and refuses special files', async () => {
  await assert.rejects(profile.readComparisonInputs(['missing', 'missing', 'missing']), /exactly two/);
  await assert.rejects(profile.readComparisonInputs(['/dev/zero', '/dev/zero']), /bounded regular file/);
});

test('comparison refuses skipped and different executed checks', () => {
  for (const checks of [
    sample.workload.checks.map(check => ({ ...check, skipped: check.step === sdk })),
    sample.workload.checks.slice(1),
    sample.workload.checks.slice(0, 1),
  ]) {
    const candidate = { ...sample, workload: { ...sample.workload, checks } };
    assert.throws(() => profile.compareProfiles(measurements('0.1.10'), measurements('0.2.0', candidate)), /configuration|checks/);
  }
});

test('comparison detects cgroup peak increases independently of sampled memory', () => {
  const candidate = { ...sample, memory: { ...sample.memory, cgroupPeakBytes: 700 } };
  const comparison = profile.compareProfiles(measurements('0.1.10'), measurements('0.2.0', candidate));
  assert.equal(comparison.ok, false);
  assert.deepEqual(comparison.regressions, ['cgroupPeakBytes', 'maxCgroupPeakBytes']);
});

for (const [field, medianField, maxField] of [
  ['cgroupPeakBytes', 'cgroupPeakBytes', 'maxCgroupPeakBytes'],
  ['peakSampledBytes', 'peakBytes', 'maxSampledPeakBytes'],
]) {
  test(`comparison detects a single ${field} increase`, () => {
    const mib = 1024 ** 2;
    const entry = { ...sample, memory: { ...sample.memory, [field]: 60 * mib } };
    const baseline = measurements('0.1.10', entry);
    const candidate = measurements('0.2.0', entry);
    candidate.reports[2].memory = { ...entry.memory, [field]: 420 * mib };

    const result = profile.compareProfiles(baseline, candidate);
    assert.equal(result.ok, false);
    assert.deepEqual(result.regressions, [maxField]);
    assert.equal(result.baseline[medianField], 60 * mib);
    assert.equal(result.candidate[medianField], 60 * mib);
    assert.equal(result.baseline[maxField], 60 * mib);
    assert.equal(result.candidate[maxField], 420 * mib);

    baseline.reports[2].memory = candidate.reports[2].memory;
    const matched = profile.compareProfiles(baseline, candidate);
    assert.equal(matched.ok, true);
    assert.equal(matched.baseline[maxField], 420 * mib);
    assert.equal(matched.candidate[maxField], 420 * mib);
  });
}

test('the client can select its own pinned local image', () => {
  const options = profile.parseArgs(['emulator', '--client-image', clientId, '--client-modules', 'node_modules']);
  assert.ok(profile.clientRunArgs({ options }).includes(clientId));
  assert.throws(() => profile.parseArgs(['emulator', '--client-image', 'client:latest']), /image ID/);
});
