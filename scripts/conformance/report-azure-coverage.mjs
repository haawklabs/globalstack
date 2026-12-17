import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const read = file => JSON.parse(readFileSync(file, 'utf8'));
const historical = read(process.argv[2] ?? 'verification.json');
const followup = read(process.argv[3] ?? 'rechecks.json');
function unique(rows) {
  const index = new Map(rows.map(row => [row.id, row]));
  assert.equal(index.size, rows.length, 'duplicate comparison');
  return index;
}
const newVersions = unique(followup.versions);
const newGroup = unique(followup.rows.filter(r => !r.repeated));
assert.equal(newGroup.size, 254);
assert.equal(newVersions.size, 15);
const summary = { historical: 0, refreshedVersion: 0, refreshedGroup: 0, specialRegion: 0, registration: 0, setupOnly: 0, mismatch: 0 };
const refreshed = unique([...followup.rows.filter(r => r.repeated), ...followup.finalRows]);
assert.equal(refreshed.size, 32);
summary.westUS2 = 0;
summary.followup = 0;
const rows = [];
const seen = new Set();
for (const r of historical.rows) {
  assert.ok(!seen.has(r.id));
  seen.add(r.id);
  assert.equal(r.result, 'matched');
  assert.deepEqual(r.differences, []);
  assert.match(r.sha256, /^[0-9a-f]{64}$/);
  let source;
  if (r.suite === 'registration') {
    source = 'registration';
  } else if (r.suite === 'environment') {
    const extra = newGroup.get(r.id);
    if (!extra) source = 'setupOnly';
    else if (extra.differences.length) source = 'mismatch';
    else if (extra.withoutRegionalSettings?.differences.length) source = 'specialRegion';
    else source = 'refreshedGroup';
  } else if (newVersions.has(r.id)) {
    assert.equal(r.suite, 'version');
    source = newVersions.get(r.id).differences.length ? 'mismatch' : 'refreshedVersion';
  } else {
    source = (r.defaultDifferences ?? r.differences).length ? 'mismatch' : 'historical';
  }
  const latest = refreshed.get(r.id);
  if (latest) {
    assert.ok(['specialRegion', 'setupOnly', 'registration'].includes(source));
    assert.deepEqual(latest.differences, []);
    if (latest.repeated) {
      assert.equal(source, 'specialRegion');
      assert.equal(latest.location, 'westus2');
    }
    source = latest.repeated ? 'westUS2' : 'followup';
  }
  const counted = ['historical', 'refreshedVersion', 'refreshedGroup', 'westUS2', 'followup'].includes(source);
  summary[source]++;
  rows.push({ id: r.id, sha256: r.sha256, source, counted });
}
assert.ok(seen.size >= 932);
assert.equal(summary.refreshedVersion, newVersions.size);
assert.equal(summary.refreshedGroup + summary.westUS2, newGroup.size);
assert.equal(summary.followup + summary.westUS2, refreshed.size);
summary.distinctMatches = rows.filter(r => r.counted).length;
console.log(JSON.stringify({ summary, rows }, null, 2));
assert.equal(summary.mismatch, 0);
assert.equal(summary.distinctMatches, seen.size);
