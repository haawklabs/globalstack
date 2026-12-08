import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const lockfiles = execFileSync('git', ['ls-files', 'experiments/production-scenarios/*/package-lock.json'], { encoding: 'utf8' })
  .split('\n').filter(Boolean);

// The OpenTelemetry API keeps its tracer provider in a process-wide slot that only API copies of the same or an
// older minor version can read. A second, newer copy returns no-op tracers and the app sends no telemetry.
test('each scenario app installs a single copy of the OpenTelemetry API', () => {
  assert.ok(lockfiles.length > 0);
  for (const lockfile of lockfiles) {
    const { packages } = JSON.parse(readFileSync(lockfile, 'utf8'));
    const copies = Object.entries(packages).filter(([path]) => path.endsWith('node_modules/@opentelemetry/api'))
      .map(([path, { version }]) => `${path} ${version}`);
    assert.ok(copies.length <= 1, `${lockfile} installs ${copies.length} copies:\n${copies.join('\n')}`);
  }
});
