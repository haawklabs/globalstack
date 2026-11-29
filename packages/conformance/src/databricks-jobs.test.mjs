import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDatabricksRunExecutor, databricksSparkImage } from '../../azure-data-plane/src/databricks-run-executor.mjs';
import { b64, workspaceFixture } from './support/databricks-fixture.mjs';

const cluster = { spark_version: '15.4.x-scala2.12', node_type_id: 'Standard_DS3_v2', num_workers: 1 };

// Captures each docker invocation and the files mounted into the Spark container, then answers like execFile.
async function fakeDocker(t, respond) {
  const directory = await mkdtemp(join(tmpdir(), 'gs-databricks-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls = [];
  const exec = async (file, args, options) => {
    const mount = args[args.indexOf('-v') + 1]?.split(':')[0];
    const files = args[0] === 'run' ? Object.fromEntries(['runner.py', 'secrets.json', 'notebook.py', 'main.py', 'etl.py']
      .filter(name => existsSync(join(mount, name))).map(name => [name, readFileSync(join(mount, name), 'utf8')])) : {};
    const runner = args.indexOf('/globalstack/job/runner.py');
    const call = { file, args, options, files, kind: args[runner + 1], source: args[runner + 2], marker: args[runner + 3],
      widgets: runner > 0 ? JSON.parse(Buffer.from(args[runner + 4], 'base64').toString()) : null, params: args.slice(runner + 5) };
    calls.push(call);
    if (args[0] !== 'run') return { stdout: '', stderr: '' };
    return respond(call);
  };
  return { calls, exec, directory };
}

async function deployWithDocker(t, respond, options = {}) {
  const docker = await fakeDocker(t, respond);
  const runTask = createDatabricksRunExecutor({ exec: docker.exec, dockerWorkloads: options.dockerWorkloads ?? true, directory: docker.directory, minimumFreeBytes: 0 });
  const fixture = await workspaceFixture(t, { runTask, ...options.service });
  return { ...fixture, docker };
}

const notebookExit = (call, value) => `\n${call.marker} ${b64(JSON.stringify(value))}\n`;

test('A spark_python_task from DBFS runs in a Spark container with run-now parameters and returns its stdout', async t => {
  const { api, service, docker } = await deployWithDocker(t, () => ({ stdout: 'rows=3\nkey=hunter22\n', stderr: 'log4j noise\n' }));
  await api('POST', '/api/2.0/secrets/scopes/create', { scope: 'etl' });
  await api('POST', '/api/2.0/secrets/put', { scope: 'etl', key: 'api', string_value: 'hunter22' });
  await api('POST', '/api/2.0/dbfs/put', { path: 'dbfs:/jobs/etl.py', contents: b64('import sys\nprint("rows=3")\n') });
  const created = await api('POST', '/api/2.1/jobs/create', { name: 'nightly', parameters: [{ name: 'env', default: 'dev' }],
    tasks: [{ task_key: 'load', new_cluster: cluster, spark_python_task: { python_file: 'dbfs:/jobs/etl.py', parameters: ['--env', '{{job.parameters.env}}'] } }] });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const jobId = created.body.job_id;
  const job = await api('GET', `/api/2.1/jobs/get?job_id=${jobId}`);
  assert.equal(job.body.settings.max_concurrent_runs, 1);
  assert.equal(job.body.settings.tasks[0].run_if, 'ALL_SUCCESS');

  const started = await api('POST', '/api/2.1/jobs/run-now', { job_id: jobId, job_parameters: { env: 'prod' } });
  assert.equal(started.status, 200);
  await service.settled();
  const [call] = docker.calls;
  assert.equal(call.file, 'docker');
  assert.deepEqual(call.args.slice(0, 4), ['run', '--rm', '--pull', 'never']);
  assert.equal(call.args[call.args.indexOf('--network') + 1], 'none');
  assert.ok(call.args.includes('globalstack.managed=databricks-run'));
  assert.ok(call.args.some(arg => arg.startsWith('globalstack.owner=')));
  assert.ok(call.args.includes(databricksSparkImage));
  assert.ok(call.args.includes('/opt/spark/bin/spark-submit'));
  assert.equal(call.kind, 'python');
  assert.equal(call.source, '/globalstack/job/etl.py');
  assert.deepEqual(call.params, ['--env', 'prod']);
  assert.equal(call.files['etl.py'], 'import sys\nprint("rows=3")\n');
  assert.match(call.files['runner.py'], /class NotebookExit/);

  const run = await api('GET', `/api/2.1/jobs/runs/get?run_id=${started.body.run_id}`);
  assert.equal(run.body.job_id, jobId);
  assert.equal(run.body.run_type, 'JOB_RUN');
  assert.deepEqual(run.body.state, { life_cycle_state: 'TERMINATED', result_state: 'SUCCESS', state_message: '', user_cancelled_or_timedout: false });
  assert.equal(run.body.status.state, 'TERMINATED');
  assert.equal(run.body.tasks[0].task_key, 'load');
  assert.deepEqual(run.body.job_parameters, [{ name: 'env', default: 'dev', value: 'prod' }]);
  const output = await api('GET', `/api/2.1/jobs/runs/get-output?run_id=${started.body.run_id}`);
  assert.equal(output.body.logs, 'rows=3\nkey=[REDACTED]\n');
  assert.equal(output.body.metadata.task_key, 'load');
  assert.equal(output.body.notebook_output, undefined);

  const runs = await api('GET', `/api/2.1/jobs/runs/list?job_id=${jobId}`);
  assert.deepEqual(runs.body.runs.map(item => item.run_id), [started.body.run_id]);
  assert.equal(runs.body.has_more, false);
});

test('A Python notebook gets widgets from parameters, secrets and dbutils.notebook.exit as its result', async t => {
  const { api, service, docker } = await deployWithDocker(t, call => ({ stdout: `connected with s3cret\n${notebookExit(call, 'done:42')}`, stderr: '' }));
  await api('POST', '/api/2.0/secrets/scopes/create', { scope: 'etl' });
  await api('POST', '/api/2.0/secrets/put', { scope: 'etl', key: 'password', string_value: 's3cret' });
  await api('POST', '/api/2.0/workspace/mkdirs', { path: '/Shared/etl' });
  const source = [
    '# Databricks notebook source',
    '# MAGIC %md',
    '# MAGIC # Load',
    '',
    '# COMMAND ----------',
    '',
    'dbutils.widgets.text("date", "1970-01-01")',
    'print(dbutils.secrets.get("etl", "password"))',
    '',
    '# COMMAND ----------',
    '',
    'dbutils.notebook.exit("done:" + dbutils.widgets.get("rows"))',
    '',
  ].join('\n');
  await api('POST', '/api/2.0/workspace/import', { path: '/Shared/etl/load', format: 'SOURCE', language: 'PYTHON', content: b64(source) });
  const { body: { cluster_id: clusterId } } = await api('POST', '/api/2.0/clusters/create', cluster);
  const created = await api('POST', '/api/2.1/jobs/create', { name: 'load', parameters: [{ name: 'region', default: 'eu' }],
    tasks: [{ task_key: 'nb', existing_cluster_id: clusterId, notebook_task: { notebook_path: '/Workspace/Shared/etl/load', base_parameters: { rows: '1', date: '2026-11-01' } } }] });
  const started = await api('POST', '/api/2.1/jobs/run-now', { job_id: created.body.job_id, notebook_params: { rows: '42' } });
  await service.settled();
  const [call] = docker.calls;
  assert.equal(call.kind, 'notebook');
  assert.deepEqual(call.widgets, { region: 'eu', rows: '42', date: '2026-11-01' });
  assert.ok(!call.files['notebook.py'].includes('%md'));
  assert.match(call.files['notebook.py'], /dbutils\.notebook\.exit/);
  assert.deepEqual(JSON.parse(call.files['secrets.json']), { etl: { backend: 'DATABRICKS', secrets: { password: b64('s3cret') } } });

  const run = await api('GET', `/api/2.1/jobs/runs/get?run_id=${started.body.run_id}`);
  assert.equal(run.body.state.result_state, 'SUCCESS');
  assert.equal(run.body.tasks[0].cluster_instance.cluster_id, clusterId);
  const output = await api('GET', `/api/2.1/jobs/runs/get-output?run_id=${run.body.tasks[0].run_id}`);
  assert.deepEqual(output.body.notebook_output, { result: 'done:42', truncated: false });
  assert.equal(output.body.logs, undefined);
});

test('A failing task reports FAILED with the Python error and skips its dependants', async t => {
  const { api, service, docker } = await deployWithDocker(t, () => {
    throw Object.assign(new Error('Command failed'), { code: 1, stdout: 'partial\n', stderr: 'Traceback (most recent call last):\n  File "x", line 1\nValueError: boom\n' });
  });
  await api('POST', '/api/2.0/dbfs/put', { path: '/jobs/main.py', contents: b64('raise ValueError("boom")') });
  const created = await api('POST', '/api/2.1/jobs/create', { name: 'chain', job_clusters: [{ job_cluster_key: 'shared', new_cluster: cluster }], tasks: [
    { task_key: 'report', depends_on: [{ task_key: 'extract' }], job_cluster_key: 'shared', spark_python_task: { python_file: 'dbfs:/jobs/main.py' } },
    { task_key: 'extract', job_cluster_key: 'shared', spark_python_task: { python_file: 'dbfs:/jobs/main.py' } },
  ] });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const started = await api('POST', '/api/2.1/jobs/run-now', { job_id: created.body.job_id });
  await service.settled();
  assert.equal(docker.calls.length, 1);
  const run = await api('GET', `/api/2.1/jobs/runs/get?run_id=${started.body.run_id}`);
  assert.equal(run.body.state.life_cycle_state, 'TERMINATED');
  assert.equal(run.body.state.result_state, 'FAILED');
  assert.match(run.body.state.state_message, /^Task extract failed/);
  const tasks = Object.fromEntries(run.body.tasks.map(task => [task.task_key, task]));
  assert.equal(tasks.extract.state.result_state, 'FAILED');
  assert.equal(tasks.report.state.result_state, 'UPSTREAM_FAILED');
  const multi = await api('GET', `/api/2.1/jobs/runs/get-output?run_id=${started.body.run_id}`);
  assert.equal(multi.status, 400);
  assert.match(multi.body.message, /runs with multiple tasks is not supported/);
  const output = await api('GET', `/api/2.1/jobs/runs/get-output?run_id=${tasks.extract.run_id}`);
  assert.equal(output.body.error, 'ValueError: boom');
  assert.match(output.body.error_trace, /Traceback/);
  assert.equal(output.body.logs, 'partial\n');
});

test('Without Docker workloads a run fails with a Databricks-shaped error naming the setting', async t => {
  const { api, service, docker } = await deployWithDocker(t, () => assert.fail('Docker must not run'), { dockerWorkloads: false });
  await api('POST', '/api/2.0/dbfs/put', { path: '/jobs/main.py', contents: b64('print(1)') });
  const started = await api('POST', '/api/2.1/jobs/runs/submit', { run_name: 'adhoc',
    tasks: [{ task_key: 'once', new_cluster: cluster, spark_python_task: { python_file: 'dbfs:/jobs/main.py' } }] });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  await service.settled();
  assert.equal(docker.calls.length, 0);
  const run = await api('GET', `/api/2.1/jobs/runs/get?run_id=${started.body.run_id}`);
  assert.equal(run.body.run_type, 'SUBMIT_RUN');
  assert.equal(run.body.state.life_cycle_state, 'INTERNAL_ERROR');
  assert.equal(run.body.state.result_state, 'FAILED');
  assert.match(run.body.state.state_message, /GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1/);
  const output = await api('GET', `/api/2.1/jobs/runs/get-output?run_id=${started.body.run_id}`);
  assert.match(output.body.error, /GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1/);
});

test('Cancelling a run aborts the container and reports CANCELED', async t => {
  let release;
  const running = new Promise(resolve => { release = resolve; });
  const { api, service, docker } = await deployWithDocker(t, call => new Promise((resolve, reject) => {
    release();
    call.options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' })));
  }));
  await api('POST', '/api/2.0/dbfs/put', { path: '/jobs/main.py', contents: b64('import time\ntime.sleep(600)') });
  const created = await api('POST', '/api/2.1/jobs/create', { name: 'slow', tasks: [{ task_key: 'sleep', new_cluster: cluster, spark_python_task: { python_file: 'dbfs:/jobs/main.py' } }] });
  const started = await api('POST', '/api/2.1/jobs/run-now', { job_id: created.body.job_id });
  await running;
  const active = await api('GET', `/api/2.1/jobs/runs/list?active_only=true`);
  assert.equal(active.body.runs[0].state.life_cycle_state, 'RUNNING');
  const skipped = await api('POST', '/api/2.1/jobs/run-now', { job_id: created.body.job_id });
  const skippedRun = await api('GET', `/api/2.1/jobs/runs/get?run_id=${skipped.body.run_id}`);
  assert.equal(skippedRun.body.state.life_cycle_state, 'SKIPPED');
  assert.match(skippedRun.body.state.state_message, /limit of 1 maximum concurrent runs/);

  assert.equal((await api('POST', '/api/2.1/jobs/runs/cancel', { run_id: started.body.run_id })).status, 200);
  await service.settled();
  const run = await api('GET', `/api/2.1/jobs/runs/get?run_id=${started.body.run_id}`);
  assert.equal(run.body.state.result_state, 'CANCELED');
  assert.equal(run.body.state.user_cancelled_or_timedout, true);
  const removal = docker.calls.find(call => call.args[0] === 'rm');
  assert.deepEqual(removal.args, ['rm', '-f', docker.calls[0].args[docker.calls[0].args.indexOf('--name') + 1]]);
});

test('Job definitions validate task types and compute, and keep wheel tasks as metadata', async t => {
  const { api, service, docker } = await deployWithDocker(t, () => ({ stdout: '', stderr: '' }));
  const sql = await api('POST', '/api/2.1/jobs/create', { name: 'x', tasks: [{ task_key: 'q', new_cluster: cluster, sql_task: { query: { query_id: '1' } } }] });
  assert.equal(sql.body.error_code, 'INVALID_PARAMETER_VALUE');
  assert.match(sql.body.message, /does not emulate sql_task/);
  const noCompute = await api('POST', '/api/2.1/jobs/create', { name: 'x', tasks: [{ task_key: 'q', notebook_task: { notebook_path: '/x' } }] });
  assert.equal(noCompute.body.message, 'One of job_cluster_key, new_cluster, or existing_cluster_id must be specified.');
  const cycle = await api('POST', '/api/2.1/jobs/create', { name: 'x', tasks: [
    { task_key: 'a', depends_on: [{ task_key: 'b' }], new_cluster: cluster, notebook_task: { notebook_path: '/x' } },
    { task_key: 'b', depends_on: [{ task_key: 'a' }], new_cluster: cluster, notebook_task: { notebook_path: '/x' } },
  ] });
  assert.match(cycle.body.message, /cycle/);
  const missing = await api('GET', '/api/2.1/jobs/get?job_id=999999');
  assert.equal(missing.status, 400);
  assert.equal(missing.body.message, 'Job 999999 does not exist.');

  const wheel = await api('POST', '/api/2.1/jobs/create', { name: 'wheel', tags: { team: 'data' },
    tasks: [{ task_key: 'pkg', new_cluster: cluster, python_wheel_task: { package_name: 'etl', entry_point: 'main' }, libraries: [{ whl: 'dbfs:/wheels/etl.whl' }] }] });
  assert.equal(wheel.status, 200);
  const update = await api('POST', '/api/2.1/jobs/update', { job_id: wheel.body.job_id, new_settings: { name: 'wheel-v2',
    tasks: [{ task_key: 'nb', new_cluster: cluster, notebook_task: { notebook_path: '/Shared/missing' } }] } });
  assert.equal(update.status, 200);
  const job = await api('GET', `/api/2.1/jobs/get?job_id=${wheel.body.job_id}`);
  assert.equal(job.body.settings.name, 'wheel-v2');
  assert.deepEqual(job.body.settings.tasks.map(task => task.task_key), ['pkg', 'nb']);
  await api('POST', '/api/2.1/jobs/update', { job_id: wheel.body.job_id, fields_to_remove: ['tasks/nb'] });
  const list = await api('GET', '/api/2.1/jobs/list');
  assert.equal(list.body.jobs[0].settings.tasks, undefined);
  assert.equal((await api('GET', '/api/2.1/jobs/list?expand_tasks=true')).body.jobs[0].settings.tasks.length, 1);

  const started = await api('POST', '/api/2.1/jobs/run-now', { job_id: wheel.body.job_id });
  await service.settled();
  assert.equal(docker.calls.length, 0);
  const run = await api('GET', `/api/2.1/jobs/runs/get?run_id=${started.body.run_id}`);
  assert.equal(run.body.state.life_cycle_state, 'INTERNAL_ERROR');
  assert.match(run.body.tasks[0].state.state_message, /python_wheel_task definitions but does not run them/);

  assert.equal((await api('POST', '/api/2.1/jobs/delete', { job_id: wheel.body.job_id })).status, 200);
  assert.equal((await api('GET', `/api/2.1/jobs/get?job_id=${wheel.body.job_id}`)).status, 400);
});

test('Notebooks with non-Python cells and non-Python notebooks fail before a container starts', async t => {
  const { api, service, docker } = await deployWithDocker(t, () => ({ stdout: '', stderr: '' }));
  await api('POST', '/api/2.0/workspace/import', { path: '/Shared/mixed', format: 'SOURCE', language: 'PYTHON',
    content: b64('print(1)\n\n# COMMAND ----------\n\n# MAGIC %sql\n# MAGIC SELECT 1\n') });
  await api('POST', '/api/2.0/workspace/import', { path: '/Shared/report', format: 'SOURCE', language: 'SQL', content: b64('SELECT 1') });
  const runs = [];
  for (const path of ['/Shared/mixed', '/Shared/report', '/Shared/absent']) {
    const started = await api('POST', '/api/2.1/jobs/runs/submit', { tasks: [{ task_key: 't', new_cluster: cluster, notebook_task: { notebook_path: path } }] });
    runs.push(started.body.run_id);
  }
  await service.settled();
  assert.equal(docker.calls.length, 0);
  const messages = [];
  for (const id of runs) messages.push((await api('GET', `/api/2.1/jobs/runs/get?run_id=${id}`)).body.tasks[0].state.state_message);
  assert.match(messages[0], /%sql cell/);
  assert.match(messages[1], /SQL notebook/);
  assert.match(messages[2], /Unable to access the notebook/);
});

test('A job run on a terminated existing cluster starts it and records activity', async t => {
  let time = Date.UTC(2026, 10, 29, 9, 0, 0);
  const { api, service } = await deployWithDocker(t, call => ({ stdout: notebookExit(call, 'ok'), stderr: '' }), { service: { now: () => time, clusterStartupMs: 1000 } });
  await api('POST', '/api/2.0/workspace/import', { path: '/Shared/nb', format: 'SOURCE', language: 'PYTHON', content: b64('dbutils.notebook.exit("ok")') });
  const { body: { cluster_id: clusterId } } = await api('POST', '/api/2.0/clusters/create', { ...cluster, autotermination_minutes: 10 });
  await api('POST', '/api/2.0/clusters/delete', { cluster_id: clusterId });
  const started = await api('POST', '/api/2.1/jobs/runs/submit', { tasks: [{ task_key: 't', existing_cluster_id: clusterId, notebook_task: { notebook_path: '/Shared/nb' } }] });
  await service.settled();
  time += 1000;
  assert.equal((await api('GET', `/api/2.0/clusters/get?cluster_id=${clusterId}`)).body.state, 'RUNNING');
  assert.equal((await api('GET', `/api/2.1/jobs/runs/get-output?run_id=${started.body.run_id}`)).body.notebook_output.result, 'ok');
  time += 10 * 60000;
  assert.equal((await api('GET', `/api/2.0/clusters/get?cluster_id=${clusterId}`)).body.state, 'TERMINATED');
});
