import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

test('the user ARM template rejects an invalid parameter and leaves no resources after removal', async () => {
  const { createArmRequestHandler } = await import('../../azure-control-plane/src/server.mjs');
  const { sendArmInMemory } = await import('../../azure-control-plane/src/arm-memory-transport.mjs');
  const handle = createArmRequestHandler({ authorization: {} });
  const request = (method, path, body, headers) => sendArmInMemory(handle, method, path, body,
    { authorization: 'Bearer globalstack-local-token', ...headers });
  const fixture = name => JSON.parse(readFileSync(new URL(`../../../scripts/e2e/second-container/projects/${name}.json`, import.meta.url)));
  const template = fixture('template');
  const { parameters } = fixture('parameters');
  const subscription = '/subscriptions/00000000-0000-0000-0000-000000000000';
  const deployment = subscription + '/providers/Microsoft.Resources/deployments/azure-arm-json-runner-smoke?api-version=2022-09-01';
  const group = subscription + '/resourceGroups/rg-gsc-project';
  const paths = [
    group + '?api-version=2022-09-01',
    group + '/providers/Microsoft.Storage/storageAccounts/gscprojectstore01?api-version=2023-05-01',
    group + '/providers/Microsoft.Network/virtualNetworks/gsc-project-net?api-version=2023-09-01',
  ];
  const apply = (params, headers) => request('PUT', deployment, {
    location: 'eastus', properties: { mode: 'Incremental', template, parameters: params },
  }, headers);
  assert.equal((await sendArmInMemory(handle, 'GET', paths[0])).status, 401);
  assert.equal((await apply({ ...parameters, stage: { value: 1 } })).status, 400);
  for (const path of paths) assert.equal((await request('GET', path)).status, 404);
  for (const stage of ['initial', 'initial', 'updated']) {
    const diagnostics = stage === 'updated' ? { 'x-globalstack-diagnostics': 'include' } : undefined;
    const response = await apply({ ...parameters, stage: { value: stage } }, diagnostics);
    if (diagnostics) assert.ok(response.body.properties.globalstackDeploymentSteps.length > 0);
    else assert.equal(response.body.properties.globalstackDeploymentSteps, undefined);
    assert.equal(response.body?.properties?.provisioningState, 'Succeeded', JSON.stringify(response.body?.error));
    for (const path of paths) assert.equal((await request('GET', path)).status, 200);
    assert.equal((await request('GET', paths[0])).body.tags.stage, stage);
  }
  const tls = version => ({ properties: { minimumTlsVersion: version } });
  assert.equal((await request('PATCH', paths[1], tls('bad'))).status, 400);
  assert.equal((await request('PATCH', paths[1], tls('TLS1_1'))).status, 200);
  assert.equal((await request('GET', paths[1])).body.properties.minimumTlsVersion, 'TLS1_1');
  assert.equal((await request('GET', paths[1])).body.properties.allowBlobPublicAccess, false);
  for (const path of [paths[0], deployment]) assert.ok([200, 202, 204].includes((await request('DELETE', path)).status));
  for (const path of [...paths, deployment]) assert.equal((await request('GET', path)).status, 404);
});

function runnerWorkspace(t) {
  const dir = mkdtempSync('.arm-runner-test-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const path of ['reports', 'work/azure-arm-json/lib', 'work/azure-ansible-yaml']) {
    mkdirSync(join(dir, path), { recursive: true });
  }
  return dir;
}

async function bash(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/bash', ['--noprofile', '--norc', ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.on('error', reject);
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
}

const stages = 'templates/runner/stages/arm-contract';
const common = `source "${stages}/common.sh"`;

test('native deployment reports accept absent metadata and still validate metadata when given', async t => {
  const dir = runnerWorkspace(t);
  const env = { ...process.env, BASH_ENV: '', WORK_DIR: join(dir, 'work'), REPORT_DIR: join(dir, 'reports'),
    PLATFORM_ID: 'azure-ansible-yaml', ARM_SUBSCRIPTION_ID: 'test-subscription' };
  const report = join(env.REPORT_DIR, 'deployment-response.json');
  const metadata = join(env.WORK_DIR, env.PLATFORM_ID, 'metadata.json');
  for (const writer of ['write_native_ansible_deployment_response', 'write_native_cli_deployment_response']) {
    const args = ['-ec', `${common}; ${writer} rg-project store`];
    const result = await bash(args, env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(readFileSync(report)).properties.outputs.resourceGroupName.value, 'rg-project');
    writeFileSync(metadata, '{"expectedOutputs":{"custom":{"value":"kept"}}}');
    const withMetadata = await bash(args, env);
    assert.equal(withMetadata.status, 0, withMetadata.stderr);
    assert.equal(JSON.parse(readFileSync(report)).properties.outputs.custom.value, 'kept');
    writeFileSync(metadata, '{broken');
    const invalid = await bash(args, env);
    assert.equal(invalid.status, 2, invalid.stderr);
    assert.match(invalid.stderr, /Bad JSON/);
    rmSync(metadata);
  }
});

test('ARM destroy removes deployment history only in GlobalStack', async t => {
  const dir = runnerWorkspace(t);
  const env = { ...process.env, BASH_ENV: '', WORK_DIR: join(dir, 'work'), REPORT_DIR: join(dir, 'reports'),
    PLATFORM_ID: 'azure-arm-json' };
  writeFileSync(join(env.WORK_DIR, env.PLATFORM_ID, 'lib/azuredeploy.parameters.json'),
    '{"parameters":{"resourceGroupName":{"value":"rg-project"}}}');
  const destroy = readFileSync(join(stages, 'destroy.sh'), 'utf8')
    .replace('source /opt/globalstack/stages/arm-contract/common.sh', common);
  for (const [provider, expected] of [['azure', ['resourcegroups']], ['globalstack', ['resourcegroups', 'deployments']]]) {
    const result = await bash(['-c', `
      timeout() { shift; "$@"; }
      az() { echo '{"accessToken":"synthetic"}'; }
      curl() {
        if [[ " $* " == *' -X POST '* ]]; then
          echo '{"access_token":"synthetic"}'
          return
        fi
        [[ ${'\${*: -1}'} == */deployments/* ]] && echo deployments >&2 || echo resourcegroups >&2
        while (( $# > 1 )); do
          if [[ $1 == -o ]]; then
            : > "$2"
            break
          fi
          shift
        done
        printf 204
      }
      ${destroy}
    `], { ...env, GLOBALSTACK_TARGET_PROVIDER: provider, TMPDIR: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stderr.trim().split('\n'), expected);
  }
});

test('entrypoint reports stage and ARM errors with the token redacted', async t => {
  const dir = runnerWorkspace(t);
  const entrypoint = readFileSync('templates/runner/common/entrypoint.sh', 'utf8')
    .replace('/opt/globalstack/globalstack-azure.sh', 'templates/runner/common/globalstack-azure.sh')
    .replace('/opt/globalstack/stages/', `${dir}/`);
  const stageDir = join(dir, 'arm-contract');
  mkdirSync(stageDir);
  const script = join(stageDir, 'deploy.sh');
  writeFileSync(script, `#!/bin/bash
    test ! -e "$REPORT_DIR/stage-deploy.json" || exit 2
    echo '{"access_token":"runner-token"}' > "$REPORT_DIR/token-response.json"
    echo '{"status":"FAIL","message":"Request failed"}' > "$REPORT_DIR/stage-deploy.json"
    echo '{"error":{"code":"InvalidRequest","message":"Bad request with runner-token"}}' > "$REPORT_DIR/deployment-response.json"
    exit 1
  `, { mode: 0o700 });
  const run = () => bash(['-c', entrypoint], {
    ...process.env, BASH_ENV: '', PROVIDER: 'Azure', ARM_SUBSCRIPTION_ID: 'test-subscription',
    LOCAL_TASK_PATH: dir, GLOBALSTACK_REPORT_DIR: join(dir, 'reports'),
    GLOBALSTACK_WORK_DIR: join(dir, 'work'), PIPELINE_STAGE_SCOPE: 'full', PIPELINE_STAGES: 'deploy',
  });
  writeFileSync(join(dir, 'reports/stage-deploy.json'), '{"status":"FAIL","message":"Stale report"}');
  const result = await run();
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Request failed/);
  assert.match(result.stdout, /InvalidRequest.*Bad request with/);
  assert.doesNotMatch(result.stdout + result.stderr, /runner-token/);
  writeFileSync(script, '#!/bin/bash\nexit 7\n');
  const silent = await run();
  assert.equal(silent.status, 1);
  assert.match(silent.stdout, /Stage command exited with code 7/);
  assert.doesNotMatch(silent.stdout, /Request failed/);
  chmodSync(script, 0o600);
  const refused = await run();
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /Missing executable stage script/);
});

test('ARM deployment polls for terminal results within the provider deadline', async t => {
  const dir = runnerWorkspace(t);
  for (const [provider, state, expected, deadline, missingSteps] of [
    ['azure', 'Succeeded', 0, 1800],
    ['globalstack', 'Succeeded', 0, 120],
    ['globalstack', 'Succeeded', 1, 120, true],
    ['globalstack', 'Failed', 1, 120],
    ['azure', 'Canceled', 1, 1800],
    ['globalstack', 'Running', 1, 120],
    ['azure', 'Running', 1, 1800],
  ]) {
    const result = await bash(['-c', `
      ${common}
      RUNNER_PRIVATE_DIR="$TMPDIR"
      RUNNER_TOKEN_RESPONSE="$RUNNER_PRIVATE_DIR/token.json"
      echo '{"access_token":"synthetic"}' > "$RUNNER_TOKEN_RESPONSE"
      curl() {
        if [[ ${provider} == globalstack && " $* " != *'x-globalstack-diagnostics: include'* ]]; then return 1; fi
        local method output
        while (( $# )); do
          case "$1" in
            -X) method="$2"; shift ;;
            -o) output="$2"; shift ;;
          esac
          shift
        done
        echo "$method" >&2
        [[ $method != GET ]] || touch "$REPORT_DIR/polled"
        if [[ $method == PUT ]]; then
          echo '{"properties":{"provisioningState":"Running"}}' > "$output"
          printf 201
        else
          echo '{"properties":{"provisioningState":"${state}","globalstackDeploymentSteps":${missingSteps ? '[]' : '[{}]'}}}' > "$output"
          printf 200
        fi
      }
      sleep() {
        SECONDS=$((SECONDS + 2))
        if [[ ${state} == Running && -f "$REPORT_DIR/polled" ]]; then SECONDS=$((SECONDS + ${deadline})); fi
      }
      put_arm_deployment deploy synthetic
    `], {
      ...process.env, TMPDIR: dir, REPORT_DIR: join(dir, 'reports'), GLOBALSTACK_TARGET_PROVIDER: provider,
    });
    assert.equal(result.status, expected, result.stderr);
    assert.deepEqual(result.stderr.trim().split('\n'), ['PUT', 'GET']);
    if (expected) {
      const report = JSON.parse(readFileSync(join(dir, 'reports/stage-deploy.json')));
      assert.match(report.message, new RegExp(missingSteps ? 'missing GlobalStack deployment steps' : state === 'Running' ? 'timed out' : state));
    }
    rmSync(join(dir, 'reports/polled'));
  }
});

for (const family of ['arm-contract', 'bicep']) {
  test(`${family} integration reports failed assertions and keeps tokens private`, async t => {
    const dir = runnerWorkspace(t);
    const reports = join(dir, 'reports');
    const parameters = '{"parameters":{"resourceGroupName":{"value":"rg-project"}}}';
    mkdirSync(join(dir, 'work/bicep-task/lib'), { recursive: true });
    writeFileSync(join(dir, 'work/bicep-task/lib/parameters.json'), parameters);
    writeFileSync(join(dir, 'work/azure-arm-json/lib/azuredeploy.parameters.json'), parameters);
    const path = `templates/runner/stages/${family}`;
    const script = readFileSync(join(path, 'integration-tests.sh'), 'utf8')
      .replace('/opt/globalstack/stages/' + family, path);
    for (const [name, outputs, message] of [
      ['wrong', {}, 'resource group name'],
      ['rg-project', null, 'deployment outputs'],
      ['rg-project', {}, 'queryable'],
    ]) {
      const response = JSON.stringify({ properties: { outputs } });
      writeFileSync(join(reports, 'deployment-response.json'), response);
      const result = await bash(['-c', `
        timeout() { shift; "$@"; }
        az() {
          local file=("$TMPDIR"/globalstack-stage.*/token.json)
          [[ "$(stat -c '%a' "${'$'}{file[0]}")" == 600 ]] || return 1
          echo '{"accessToken":"private-runner-token"}'
        }
        curl() {
          [[ " $* " == *'Authorization: Bearer private-runner-token '* ]] || return 1
          echo '{"name":"${name}","diagnostic":"private-runner-token"}'
        }
        ${script}
      `], {
        ...process.env, GLOBALSTACK_TARGET_PROVIDER: 'azure', REPORT_DIR: reports,
        WORK_DIR: join(dir, 'work'), PLATFORM_ID: 'azure-arm-json', TMPDIR: dir,
      });
      assert.equal(result.status, message === 'queryable' ? 0 : 1, result.stderr);
      const report = readFileSync(join(reports, 'stage-integration-tests.json'), 'utf8');
      assert.match(JSON.parse(report).message, new RegExp(message));
      assert.doesNotMatch(report + result.stdout + result.stderr, /private-runner-token/);
      assert.equal(readdirSync(dir).length, 2);
      for (const file of readdirSync(reports)) {
        assert.doesNotMatch(readFileSync(join(reports, file), 'utf8'), /private-runner-token/);
      }
    }
  });
}

test('provider drift verification reads the original TLS setting from ARM', async t => {
  const dir = runnerWorkspace(t);
  const script = readFileSync(join(stages, 'provider-lifecycle.sh'), 'utf8')
    .replace('/opt/globalstack/stages/arm-contract/common.sh', stages + '/common.sh')
    .split('\nif is_native_hcl_platform; then')[0];
  for (const [restored, expected] of [['TLS1_2', 0], ['TLS1_1', 1]]) {
    const result = await bash(['-c', `
      ${script}
      storage_account_name() { echo store; }
      storage_account_url() { echo storage-ARM; }
      token=synthetic
      RUNNER_TOKEN_RESPONSE="$REPORT_DIR/../token.json"
      echo '{"access_token":"synthetic"}' > "$RUNNER_TOKEN_RESPONSE"
      curl() {
        [[ " $* " == *'Authorization: Bearer synthetic '* && "${'$'}{*: -1}" == storage-ARM ]] || return 1
        if [[ " $* " == *' -X PATCH '* ]]; then
          echo TLS1_1 > "$REPORT_DIR/tls"
        else
          printf '{"properties":{"minimumTlsVersion":"%s"}}' "$(cat "$REPORT_DIR/tls")"
        fi
      }
      echo TLS1_2 > "$REPORT_DIR/tls"
      mutate_drift_target
      echo ${restored} > "$REPORT_DIR/tls"
      verify_drift_restored
    `], { ...process.env, REPORT_DIR: join(dir, 'reports') });
    assert.equal(result.status, expected, result.stderr);
    if (expected) {
      assert.match(readFileSync(join(dir, 'reports/stage-provider-lifecycle.json'), 'utf8'), /restore.*minimumTlsVersion/);
    }
  }
});

test('Bicep deploy keeps default runner names and diagnostics', async t => {
  const dir = runnerWorkspace(t);
  const reports = join(dir, 'reports');
  writeFileSync(join(reports, 'main.azuredeploy.json'), '{}');
  mkdirSync(join(dir, 'work/bicep-task/lib'), { recursive: true });
  writeFileSync(join(dir, 'work/bicep-task/lib/parameters.json'), '{}');
  const script = readFileSync('templates/runner/stages/bicep/deploy.sh', 'utf8')
    .replace('/opt/globalstack/stages/', 'templates/runner/stages/');
  for (const secret of ['', 'DeploymentSteps']) {
    const result = await bash(['-c', `
      source templates/runner/common/globalstack-azure.sh
      setup_globalstack_azure_env
      curl() { echo '{"access_token":"synthetic"}'; }
      az() {
        echo '{"properties":{"provisioningState":"Succeeded","globalstackDeploymentSteps":[{}],"name":"globalstack","id":"rg-globalstack","diagnostic":"DeploymentSteps"}}'
      }
      ${script}
    `], { PATH: process.env.PATH, TMPDIR: dir, WORK_DIR: join(dir, 'work'), REPORT_DIR: reports,
      ...(secret ? { AZURE_CLIENT_SECRET: secret } : {}) });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(reports, 'deployment-response.json'))).properties, {
      provisioningState: 'Succeeded', globalstackDeploymentSteps: [{}], name: 'globalstack', id: 'rg-globalstack',
      diagnostic: secret ? '[redacted]' : 'DeploymentSteps',
    });
  }
});

for (const stage of ['deploy', 'provider-lifecycle']) {
  test(`native ${stage} keeps credentials out of ARM answers and script logs`, async t => {
    const dir = runnerWorkspace(t);
    const reports = join(dir, 'reports');
    const script = readFileSync(join(stages, stage + '.sh'), 'utf8')
      .replace('source /opt/globalstack/stages/arm-contract/common.sh', `
        ${common}
        is_native_azd_platform() { return 0; }
        setup_native_azd() { setup_native_cli_auth; }
        run_azd() { fake_azd "$@"; }
        resource_group_name() { echo "rg-$TEST_TOKEN"; }
        storage_account_name() { echo store; }
      `);
    const result = await bash(['-c', `
      export ARM_CLIENT_SECRET="secret-$RANDOM-$RANDOM"
      export TEST_TOKEN="token-$RANDOM-$RANDOM"
      printf '%s\\n' "$ARM_CLIENT_SECRET" "$TEST_TOKEN" > "$TMPDIR/credentials"
      curl() {
        case "$*" in
          *'-X POST'*) jq -n --arg token "$TEST_TOKEN" '{access_token:$token}' ;;
          *storageAccounts*) jq -n '{name:"store", diagnostic:env.TEST_TOKEN, client:env.ARM_CLIENT_SECRET}' ;;
          *) jq -n '{name:("rg-"+env.TEST_TOKEN), diagnostic:env.TEST_TOKEN, client:env.ARM_CLIENT_SECRET}' ;;
        esac
      }
      fake_azd() {
        case "$*" in
          'up --no-prompt')
            echo "stdout $TEST_TOKEN $ARM_CLIENT_SECRET"
            echo "stderr $TEST_TOKEN $ARM_CLIENT_SECRET" >&2
            ;;
          'env get-values --output json') jq -n '{account:"store"}' ;;
          'env get-value AZURE_STORAGE_ACCOUNT') echo store ;;
          *) return 1 ;;
        esac
      }
      ${script}
    `], { PATH: process.env.PATH, TMPDIR: dir, WORK_DIR: join(dir, 'work'), REPORT_DIR: reports });
    assert.equal(result.status, 0, result.stderr);
    const secrets = readFileSync(join(dir, 'credentials'), 'utf8').trim().split('\n');
    const files = readdirSync(reports).map(file => readFileSync(join(reports, file), 'utf8'));
    for (const secret of secrets) assert.ok(files.every(file => !file.includes(secret)));
    assert.deepEqual(readdirSync(dir).sort(), ['credentials', 'reports', 'work']);
    assert.ok(files.some(file => file.includes('stdout [redacted] [redacted]')));
    assert.ok(files.some(file => file.includes('stderr [redacted] [redacted]')));
    assert.equal(JSON.parse(readFileSync(join(reports, 'stage-' + stage + '.json'))).status, 'PASS');
  });
}

test('a client secret stays redacted after a stage drops it for another sign-in', async t => {
  const dir = runnerWorkspace(t);
  const result = await bash(['-c', `
    export ARM_CLIENT_SECRET="secret-$RANDOM-$RANDOM"
    original="$ARM_CLIENT_SECRET"
    source "$STAGE_SUPPORT"
    RUNNER_TOKEN_RESPONSE="$TMPDIR/token.json"
    echo '{"access_token":null}' > "$RUNNER_TOKEN_RESPONSE"
    unset ARM_CLIENT_SECRET
    jq -n --arg value "$original" '{value:$value}' | redact_runner_output
  `], { PATH: process.env.PATH, TMPDIR: dir, STAGE_SUPPORT: join(stages, '..', 'stage-support.sh') });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { value: '[redacted]' });
});
