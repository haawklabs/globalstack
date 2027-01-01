import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { test } from 'node:test';
import { clients, report, row } from './table.mjs';

const rows = Object.entries(clients).map(([id, { versions }]) => ({ id, versions, status: 'pass' }));
test('all fifteen distinct pinned versions pass', () => assert.equal(report(rows, true).passed, true));
test('missing, duplicate, mismatched and not-run rows fail', () => {
  const [first, ...rest] = rows;
  for (const bad of [rest, [...rest, first, first], [...rest, { ...first, versions: ['wrong'] }],
    [...rest, { ...first, status: 'not run' }]]) assert.equal(report(bad, true).passed, false);
  assert.equal(report(rows, false).results.find(r => r.id === 'ans').status, 'fail');
});
test('success needs the reported pin and the final assertion', () => {
  const version = 'version: azure-cli 2.92.0\n';
  const completed = 'rehearsal: completed\n';
  assert.equal(row('arm', 'success', version + completed).status, 'pass');
  assert.equal(row('arm', 'success', version).status, 'fail');
  assert.equal(row('arm', 'success', version.replace('2.92.0', '2.0.0') + completed).status, 'fail');
  assert.equal(row('arm', 'failure', version + completed).status, 'fail');
  assert.equal(row('arm', 'skipped', '').status, 'not run');
});

test('both Bicep compiler paths require one numeric version before deployment', t => {
  const work = mkdtempSync('.bicep-test-');
  t.after(() => rmSync(work, { recursive: true }));
  const compiler = readFileSync('scripts/e2e/second-container-clients.sh', 'utf8').match(/^compile_bicep\(\) \{\n[\s\S]*?^\}/m)[0];
  const pin = 'Bicep CLI version 0.48.1 (abcdef)';
  for (const args of [[], ['/bin/sh']]) {
    for (const [output, version] of [['', ''], ['Bicep CLI version unknown', ''],
      [pin + '\n' + pin, ''], [pin, '0.48.1'], [pin.replace('0.48.1', '0.48.2'), '0.48.2']]) {
      const result = spawnSync('bash', ['-c', `
        timeout() { [[ \${@: -1} != --version ]] || printf '%s\\n' "$OUTPUT"; }
        az() { case "$1" in config) return 0 ;; version) echo 2.92.0 ;; *) return 42 ;; esac; }
        export -f az
        export AZURE_CLIENT_ID=test AZURE_CLIENT_SECRET=test AZURE_TENANT_ID=test
        work="$WORK" fixtures=/fixtures run=test bicep_image=compiler az_image=azure
        ${compiler}
        compile_bicep "$@" || exit 1
        GSC_BICEP_VERSION=\${bicep_args[1]#*=} bash scripts/e2e/second-container/bicep.sh
      `, 'bicep', ...args], { encoding: 'utf8', env: { ...process.env, OUTPUT: output, WORK: work } });
      assert.equal(result.status, version ? 42 : 1, JSON.stringify(output));
      assert.equal(result.stdout, version ? `version: bicep ${version}\nversion: azure-cli 2.92.0\n` : '');
      if (version) {
        const log = result.stdout + 'rehearsal: completed\n';
        assert.equal(row('bicep', 'success', log).status, output === pin ? 'pass' : 'fail');
      }
    }
  }
});
