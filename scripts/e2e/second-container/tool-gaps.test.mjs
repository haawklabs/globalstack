import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { clients, report } from './table.mjs';

test('the workflow requires evidence for every new path', () => {
  const workflow = readFileSync('.github/workflows/client-checks.yml', 'utf8');
  const matrix = workflow.match(/client: \[([^\]]+)\]/)[1].split(', ');
  for (const id of ['arm-runner', 'pulumi-py-runner', 'pulumi-yaml-runner', 'ansible-runner',
    'tofu-azurerm', 'tofu-host', 'pulumi-host', 'ansible-host']) {
    assert.ok(matrix.includes(id), id);
    assert.ok(Object.hasOwn(clients, id), id);
  }
  assert.deepEqual([...matrix, 'ans'].sort(), Object.keys(clients).sort());
  const rows = Object.entries(clients).map(([id, { versions }]) => ({ id, versions, status: 'pass' }));
  assert.equal(report(rows, true).passed, true);
  for (const id of matrix) assert.equal(report(rows.filter(row => row.id !== id), true).passed, false, id);
});

test('Terraform and OpenTofu require ARM to confirm drift repair', t => {
  const dir = mkdtempSync('.terraform-drift-test-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(dir + '/main.tf', 'stage = "desired"\n');
  const script = readFileSync(new URL('./terraform.sh', import.meta.url), 'utf8')
    .replaceAll('/tmp/', './').replace('/fixtures/terraform/', './');
  for (const tool of ['terraform', 'tofu']) {
    for (const repaired of [true, false]) {
      const result = spawnSync('/bin/sh', ['-c', `
        cd "$1"
        shift
        arm_stage=desired
        locked=false
        removed=false
        provider() {
          case "$*" in
            'version -json') echo '{"provider_selections":{"azurerm":"1"}}' ;;
            version) printf '%s\\n' '${tool === 'tofu' ? 'OpenTofu' : 'Terraform'} v1' '+ provider azurerm 1' ;;
            'output -raw blob_endpoint') echo 'https://gsctfstore01.blob.core.windows.net/' ;;
            'plan '*' -out=repair') return 2 ;;
            'apply '*repair) ${repaired ? 'arm_stage=$expected_stage' : ':'} ;;
            'apply '*-auto-approve) arm_stage=updated ;;
            destroy*) if $locked; then echo ScopeLocked >&2; return 1; fi; removed=true ;;
          esac
        }
        terraform() { provider "$@"; }
        tofu() { provider "$@"; }
        python() { python3 "$@"; }
        curl() {
          case " $* " in
            *' -X PATCH '*) arm_stage=drift ;;
            *' -X PUT '*) locked=true ;;
            *' -X DELETE '*) locked=false ;;
            *' -w '*) if $removed; then echo 404; else echo 200; fi ;;
            *'/resourceGroups/gsc-tf-rg?api-version='*) printf '{"tags":{"stage":"%s"}}' "$arm_stage" ;;
            *) return 1 ;;
          esac
        }
        expected_stage=${tool === 'tofu' ? 'updated' : 'desired'}
        ${script}
      `, 'test', dir, tool], { encoding: 'utf8', timeout: 5000,
        env: { PATH: process.env.PATH, GLOBALSTACK_ENDPOINT: 'mock-arm', ARM_SUBSCRIPTION_ID: 'test' } });
      assert.equal(result.status, repaired ? 0 : 1, result.stdout + result.stderr);
      assert.equal(result.stdout.includes('rehearsal: completed'), repaired);
      if (!repaired) assert.match(result.stderr, /ARM returned an unexpected stage tag/);
    }
  }
});
