import assert from 'node:assert/strict';
import { test } from 'node:test';
import { after, dataFactoryFixture, factoryId, ref } from './support/data-factory-fixture.mjs';
import { nextScheduleOccurrence } from '../../azure-data-plane/src/data-factory-schedule.mjs';

const expr = value => ({ value, type: 'Expression' });
const wait = (name, seconds = 1, dependsOn = []) => ({ name, type: 'Wait', dependsOn, typeProperties: { waitTimeInSeconds: seconds } });
const setVariable = (name, variableName, value, dependsOn = []) => ({ name, type: 'SetVariable', dependsOn, typeProperties: { variableName, value } });
const fail = (name, message, errorCode, dependsOn = []) => ({ name, type: 'Fail', dependsOn, typeProperties: { message, errorCode } });
const window = { lastUpdatedAfter: '2000-01-01T00:00:00Z', lastUpdatedBefore: '2100-01-01T00:00:00Z' };

test('createRun validates parameters and run queries filter and order runs', async t => {
  const { management, ok, factory, child, runPipeline, startRun } = await dataFactoryFixture(t);
  await factory();
  await ok('PUT', child('adf1', 'pipelines', 'p1'), { properties: {
    parameters: { name: { type: 'String' }, count: { type: 'Int', defaultValue: 2 }, list: { type: 'Array', defaultValue: [] } },
    variables: { out: { type: 'String' } },
    activities: [setVariable('Set', 'out', '@concat(pipeline().parameters.name, string(add(pipeline().parameters.count, 1)))')] } });
  const missing = await management('POST', `${child('adf1', 'pipelines', 'p1')}/createRun`, {});
  assert.equal(missing.status, 400);
  assert.equal(missing.body.error.code, 'BadRequest');
  const wrongType = await management('POST', `${child('adf1', 'pipelines', 'p1')}/createRun`, { name: 'a', count: 'many' });
  assert.equal(wrongType.status, 400);
  const unknownPipeline = await management('POST', `${child('adf1', 'pipelines', 'nope')}/createRun`, {});
  assert.equal(unknownPipeline.status, 404);
  const recovery = await management('POST', `${child('adf1', 'pipelines', 'p1')}/createRun?isRecovery=true`, { name: 'a' });
  assert.equal(recovery.status, 501);

  const run = await runPipeline('adf1', 'p1', { name: 'n', count: '4', list: '["x"]' });
  assert.equal(run.status, 'Succeeded');
  assert.equal(run.pipelineName, 'p1');
  assert.deepEqual(run.parameters, { name: 'n', count: '4', list: '["x"]' });
  assert.equal(run.invokedBy.invokedByType, 'Manual');
  assert.equal(run.invokedBy.name, 'Manual');
  assert.equal(run.runGroupId, run.runId);
  assert.ok(run.durationInMs >= 0 && Date.parse(run.runEnd) >= Date.parse(run.runStart));
  assert.equal(run.message, '');
  const activities = await ok('POST', `${factoryId('adf1')}/pipelineruns/${run.runId}/queryActivityruns`, window);
  assert.equal(activities.value.length, 1);
  assert.deepEqual(activities.value[0].output, { name: 'out', value: 'n5' });
  assert.equal(activities.value[0].status, 'Succeeded');
  assert.deepEqual(activities.value[0].error, { errorCode: '', message: '', failureType: '', target: 'Set', details: '' });
  assert.equal(activities.value[0].pipelineRunId, run.runId);

  await ok('PUT', child('adf1', 'pipelines', 'p2'), { properties: { activities: [fail('Boom', 'bad', '42')] } });
  const failedId = await startRun('adf1', 'p2');
  await runPipeline('adf1', 'p2');
  const failedRun = await runPipeline('adf1', 'p2');
  assert.equal(failedRun.status, 'Failed');
  const byName = await ok('POST', `${factoryId('adf1')}/queryPipelineRuns`, { ...window,
    filters: [{ operand: 'PipelineName', operator: 'Equals', values: ['p2'] }], orderBy: [{ orderBy: 'RunStart', order: 'DESC' }] });
  assert.equal(byName.value.length, 3);
  assert.ok(byName.value.every(item => item.pipelineName === 'p2'));
  assert.ok(byName.value.some(item => item.runId === failedId));
  assert.ok(Date.parse(byName.value[0].runStart) >= Date.parse(byName.value[2].runStart));
  const succeeded = await ok('POST', `${factoryId('adf1')}/queryPipelineRuns`, { ...window, filters: [{ operand: 'Status', operator: 'In', values: ['Succeeded'] }] });
  assert.deepEqual(succeeded.value.map(item => item.runId), [run.runId]);
  const missingWindow = await management('POST', `${factoryId('adf1')}/queryPipelineRuns`, {});
  assert.equal(missingWindow.status, 400);
  const unknownRun = await management('GET', `${factoryId('adf1')}/pipelineruns/00000000-0000-0000-0000-000000000000`);
  assert.equal(unknownRun.status, 404);
});

test('dependsOn conditions drive skipping and the leaf rule decides the pipeline status', async t => {
  const { ok, factory, child, runPipeline, activityRuns } = await dataFactoryFixture(t);
  await factory();
  await ok('PUT', child('adf1', 'pipelines', 'ifelse'), { properties: { activities: [
    fail('A', "@concat('bad ', 'input')", '500'),
    wait('OnSuccess', 1, [after('A', 'Succeeded')]),
    wait('OnFailure', 1, [after('A', 'Failed')]),
    wait('OnCompletion', 1, [after('A', 'Completed')]),
  ] } });
  const run = await runPipeline('adf1', 'ifelse');
  assert.equal(run.status, 'Failed', 'a skipped leaf is evaluated through its failed parent');
  assert.equal(run.message, 'Operation on target A failed: bad input');
  const runs = await activityRuns('adf1', run.runId);
  assert.deepEqual(runs.map(item => item.activityName).sort(), ['A', 'OnCompletion', 'OnFailure'], 'skipped activities have no activity run');
  const failed = runs.find(item => item.activityName === 'A');
  assert.equal(failed.status, 'Failed');
  assert.deepEqual(failed.error, { errorCode: '500', message: 'bad input', failureType: 'UserError', target: 'A', details: '' });

  await ok('PUT', child('adf1', 'pipelines', 'skipchain'), { properties: { activities: [
    fail('A', 'oops', '1'),
    wait('OnSuccess', 1, [after('A', 'Succeeded')]),
    wait('AfterSkip', 1, [after('OnSuccess', 'Skipped')]),
  ] } });
  const skipChain = await runPipeline('adf1', 'skipchain');
  assert.equal(skipChain.status, 'Succeeded', 'the only leaf ran after a Skipped dependency and succeeded');
  assert.ok((await activityRuns('adf1', skipChain.runId)).some(item => item.activityName === 'AfterSkip'));

  await ok('PUT', child('adf1', 'pipelines', 'trycatch'), { properties: { activities: [
    fail('A', 'oops', '1'),
    wait('Handler', 1, [after('A', 'Failed')]),
  ] } });
  assert.equal((await runPipeline('adf1', 'trycatch')).status, 'Succeeded', 'a handled failure lets the pipeline succeed');

  await ok('PUT', child('adf1', 'pipelines', 'multi'), { properties: { activities: [
    wait('A'), fail('B', 'nope', '2'),
    wait('Both', 1, [after('A', 'Succeeded'), after('B', 'Succeeded')]),
  ] } });
  const multi = await runPipeline('adf1', 'multi');
  assert.equal(multi.status, 'Failed');
  assert.ok(!(await activityRuns('adf1', multi.runId)).some(item => item.activityName === 'Both'));
});

test('ForEach runs sequentially or in parallel batches with item() and Append Variable', async t => {
  let active = 0, peak = 0;
  const sleep = async () => { active += 1; peak = Math.max(peak, active); await new Promise(resolve => setTimeout(resolve, 5)); active -= 1; };
  const { ok, factory, child, runPipeline, activityRuns } = await dataFactoryFixture(t, { sleep });
  await factory();
  const loop = (isSequential, batchCount) => ({ properties: { variables: { seen: { type: 'Array' } }, activities: [{
    name: 'Each', type: 'ForEach', typeProperties: { items: expr('@range(0, 7)'), isSequential, ...(batchCount ? { batchCount } : {}), activities: [
      wait('Pause'),
      { name: 'Add', type: 'AppendVariable', dependsOn: [after('Pause')], typeProperties: { variableName: 'seen', value: '@item()' } },
    ] } }, setVariable('Copy', 'seen', "@variables('seen')", [after('Each')])] } });

  await ok('PUT', child('adf1', 'pipelines', 'parallel'), loop(false, 3));
  const parallel = await runPipeline('adf1', 'parallel');
  assert.equal(parallel.status, 'Succeeded');
  assert.equal(peak, 3, 'batchCount bounds parallel iterations');
  const seen = (await activityRuns('adf1', parallel.runId)).find(item => item.activityName === 'Copy').output.value;
  assert.deepEqual([...seen].sort(), [0, 1, 2, 3, 4, 5, 6]);
  const inner = (await activityRuns('adf1', parallel.runId)).filter(item => item.activityName === 'Pause');
  assert.equal(inner.length, 7);
  assert.equal(new Set(inner.map(item => item.iterationHash)).size, 7);

  peak = 0;
  await ok('PUT', child('adf1', 'pipelines', 'sequential'), loop(true));
  const sequential = await runPipeline('adf1', 'sequential');
  assert.equal(peak, 1);
  assert.deepEqual((await activityRuns('adf1', sequential.runId)).find(item => item.activityName === 'Copy').output.value, [0, 1, 2, 3, 4, 5, 6]);

  await ok('PUT', child('adf1', 'pipelines', 'innerfail'), { properties: { activities: [{ name: 'Each', type: 'ForEach', typeProperties: {
    items: expr('@createArray(1, 2, 3)'), activities: [{ name: 'Check', type: 'IfCondition', typeProperties: { expression: expr('@equals(item(), 2)'),
      ifTrueActivities: [fail('Two', "@concat('item ', string(item()))", 'E2')] } }] } }] } });
  const failed = await runPipeline('adf1', 'innerfail');
  assert.equal(failed.status, 'Failed');
  assert.equal(failed.message, 'Operation on target Each failed: Activity failed because an inner activity failed; Inner activity name: Check, Error: Activity failed because an inner activity failed; Inner activity name: Two, Error: item 2');
  assert.equal((await activityRuns('adf1', failed.runId)).filter(item => item.activityName === 'Check').length, 3, 'other iterations still run');
});

test('If Condition, Switch, Until, Filter and variable type checks', async t => {
  const { ok, factory, child, runPipeline, activityRuns } = await dataFactoryFixture(t);
  await factory();
  await ok('PUT', child('adf1', 'pipelines', 'control'), { properties: {
    parameters: { mode: { type: 'String' }, flag: { type: 'Bool' } },
    variables: { branch: { type: 'String' }, choice: { type: 'String' }, ticks: { type: 'Array' }, done: { type: 'Boolean' } },
    activities: [
      { name: 'If', type: 'IfCondition', typeProperties: { expression: expr('@pipeline().parameters.flag'),
        ifTrueActivities: [setVariable('Yes', 'branch', 'yes')], ifFalseActivities: [setVariable('No', 'branch', 'no')] } },
      { name: 'Switch', type: 'Switch', typeProperties: { on: expr('@pipeline().parameters.mode'),
        cases: [{ value: 'a', activities: [setVariable('CaseA', 'choice', 'case a')] }, { value: 'b', activities: [setVariable('CaseB', 'choice', 'case b')] }],
        defaultActivities: [setVariable('Default', 'choice', 'default')] } },
      { name: 'Until', type: 'Until', typeProperties: { expression: expr("@greaterOrEquals(length(variables('ticks')), 3)"), timeout: '0.00:10:00',
        activities: [{ name: 'Tick', type: 'AppendVariable', typeProperties: { variableName: 'ticks', value: "@length(variables('ticks'))" } }] } },
      { name: 'Filter', type: 'Filter', dependsOn: [after('Until')], typeProperties: { items: expr("@variables('ticks')"), condition: expr('@greater(item(), 0)') } },
      setVariable('Report', 'branch', "@concat(variables('branch'), '|', variables('choice'), '|', string(activity('Filter').output.FilteredItemsCount))",
        [after('If'), after('Switch'), after('Filter')]),
    ] } });
  const outputs = async parameters => {
    const run = await runPipeline('adf1', 'control', parameters);
    assert.equal(run.status, 'Succeeded', run.message);
    return Object.fromEntries((await activityRuns('adf1', run.runId)).map(item => [item.activityName, item]));
  };
  const first = await outputs({ mode: 'b', flag: true });
  assert.equal(first.Report.output.value, 'yes|case b|2');
  assert.deepEqual(first.Filter.output, { ItemsCount: 3, FilteredItemsCount: 2, Value: [1, 2] });
  assert.ok(first.CaseB && !first.CaseA && !first.Default && first.Yes && !first.No);
  assert.equal((await outputs({ mode: 'z', flag: false })).Report.output.value, 'no|default|2');

  await ok('PUT', child('adf1', 'pipelines', 'badtype'), { properties: { variables: { done: { type: 'Boolean' } },
    activities: [setVariable('Set', 'done', 'yes')] } });
  const badType = await runPipeline('adf1', 'badtype');
  assert.equal(badType.status, 'Failed');
  assert.match(badType.message, /The variable 'done' of type 'Boolean' cannot be initialized or updated with value of type 'String'/);

  await ok('PUT', child('adf1', 'pipelines', 'badexpr'), { properties: { activities: [
    { name: 'If', type: 'IfCondition', typeProperties: { expression: expr("@activity('Ghost').output"), ifTrueActivities: [] } }] } });
  const badExpression = await runPipeline('adf1', 'badexpr');
  assert.equal(badExpression.status, 'Failed');
  const [ifRun] = await activityRuns('adf1', badExpression.runId);
  assert.equal(ifRun.error.errorCode, 'InvalidTemplate');
});

test('Execute Pipeline passes parameters, waits for the child and propagates failures and return values', async t => {
  const { ok, factory, child, runPipeline, activityRuns, runner, route } = await dataFactoryFixture(t);
  await factory();
  await ok('PUT', child('adf1', 'pipelines', 'child'), { properties: { parameters: { name: { type: 'String' }, fail: { type: 'Bool', defaultValue: false } },
    activities: [
      { name: 'Gate', type: 'IfCondition', typeProperties: { expression: expr('@pipeline().parameters.fail'), ifTrueActivities: [fail('Stop', 'child failed', 'C1')] } },
      { name: 'Return', type: 'SetVariable', dependsOn: [after('Gate')], typeProperties: { variableName: 'pipelineReturnValue', setSystemVariable: true,
        value: [{ key: 'greeting', value: { type: 'Expression', content: "@concat('hi ', pipeline().parameters.name)" } }] } },
    ] } });
  await ok('PUT', child('adf1', 'pipelines', 'parent'), { properties: { parameters: { fail: { type: 'Bool', defaultValue: false } },
    variables: { result: { type: 'String' } }, activities: [
      { name: 'Run', type: 'ExecutePipeline', typeProperties: { pipeline: ref('child', 'PipelineReference'), waitOnCompletion: true,
        parameters: { name: '@pipeline().RunId', fail: '@pipeline().parameters.fail' } } },
      setVariable('Use', 'result', "@activity('Run').output.pipelineReturnValue.greeting", [after('Run')]),
    ] } });
  const parent = await runPipeline('adf1', 'parent');
  assert.equal(parent.status, 'Succeeded', parent.message);
  const runs = await activityRuns('adf1', parent.runId);
  const execute = runs.find(item => item.activityName === 'Run');
  assert.equal(runs.find(item => item.activityName === 'Use').output.value, `hi ${parent.runId}`);
  const childRun = (await runner.getRun({ route: route('adf1'), runId: execute.output.pipelineRunId })).body;
  assert.equal(childRun.status, 'Succeeded');
  assert.equal(childRun.invokedBy.invokedByType, 'PipelineActivity');
  assert.equal(childRun.invokedBy.pipelineRunId, parent.runId);
  assert.equal(childRun.runGroupId, parent.runGroupId);
  assert.equal(execute.output.pipelineName, 'child');

  const failing = await runPipeline('adf1', 'parent', { fail: true });
  assert.equal(failing.status, 'Failed');
  const failedExecute = (await activityRuns('adf1', failing.runId)).find(item => item.activityName === 'Run');
  assert.equal(failedExecute.error.errorCode, 'C1');
  assert.match(failedExecute.error.message, /Operation on target Gate failed: .*child failed/);
});

test('cancel stops a running pipeline and, recursively, its child runs', async t => {
  const sleep = (ms, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
  const { management, ok, factory, child, startRun, waitRun, activityRuns, runner, route } = await dataFactoryFixture(t, { sleep });
  await factory();
  await ok('PUT', child('adf1', 'pipelines', 'slow'), { properties: { activities: [wait('Long', 3600), wait('Next', 1, [after('Long')])] } });
  await ok('PUT', child('adf1', 'pipelines', 'outer'), { properties: { activities: [{ name: 'Run', type: 'ExecutePipeline',
    typeProperties: { pipeline: ref('slow', 'PipelineReference'), waitOnCompletion: true } }] } });
  const runId = await startRun('adf1', 'outer');
  let childId;
  for (let attempt = 0; attempt < 100 && !childId; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 5));
    childId = runner.runsFor(route('adf1')).values().find(run => run.pipelineName === 'slow')?.runId;
  }
  assert.ok(childId);
  assert.equal((await ok('GET', `${factoryId('adf1')}/pipelineruns/${runId}`)).status, 'InProgress');
  assert.equal((await management('POST', `${factoryId('adf1')}/pipelineruns/${runId}/cancel?isRecursive=true`)).status, 200);
  const cancelled = await waitRun('adf1', runId);
  assert.equal(cancelled.status, 'Cancelled');
  const childRun = await waitRun('adf1', childId);
  assert.equal(childRun.status, 'Cancelled');
  const childActivities = await activityRuns('adf1', childId);
  assert.deepEqual(childActivities.map(item => [item.activityName, item.status]), [['Long', 'Cancelled']]);
  const again = await management('POST', `${factoryId('adf1')}/pipelineruns/${runId}/cancel`);
  assert.equal(again.status, 400);
});

test('Web activity calls the endpoint with managed identity tokens and reports HTTP failures', async t => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/fail')) return new Response('{"error":"nope"}', { status: 500, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify({ ok: true, items: [1, 2] }), { status: 200, headers: { 'content-type': 'application/json', 'x-request': 'r1' } });
  };
  const tokenProvider = async ({ principalId, resource }) => `token-for-${principalId}-${resource}`;
  const { ok, factory, child, runPipeline, activityRuns } = await dataFactoryFixture(t, { fetch, tokenProvider });
  const created = await factory();
  await ok('PUT', child('adf1', 'pipelines', 'web'), { properties: { parameters: { path: { type: 'String', defaultValue: 'ok' } }, activities: [
    { name: 'Call', type: 'WebActivity', typeProperties: { url: '@concat(\'https://api.example.test/\', pipeline().parameters.path)', method: 'POST',
      headers: { 'x-run': '@pipeline().RunId' }, body: { value: '@json(\'{"a":1}\')', type: 'Expression' },
      authentication: { type: 'MSI', resource: 'api://example' } } },
  ] } });
  const run = await runPipeline('adf1', 'web');
  assert.equal(run.status, 'Succeeded', run.message);
  const [call] = calls;
  assert.equal(call.url, 'https://api.example.test/ok');
  assert.equal(call.init.headers['x-run'], run.runId);
  assert.equal(call.init.headers.Authorization, `Bearer token-for-${created.identity.principalId}-api://example`);
  assert.equal(call.init.body, '{"a":1}');
  const [web] = await activityRuns('adf1', run.runId);
  assert.equal(web.output.ok, true);
  assert.deepEqual(web.output.items, [1, 2]);
  assert.equal(web.output.ADFWebActivityResponseHeaders['x-request'], 'r1');
  const failed = await runPipeline('adf1', 'web', { path: 'fail' });
  assert.equal(failed.status, 'Failed');
  const [failedCall] = await activityRuns('adf1', failed.runId);
  assert.equal(failedCall.error.errorCode, '2108');
});

test('schedule triggers fire on the injected clock and stop firing when stopped', async t => {
  let now = new Date('2026-05-01T10:05:00Z');
  const { management, ok, factory, child, runner, route } = await dataFactoryFixture(t, { clock: () => now });
  await factory();
  await ok('PUT', child('adf1', 'pipelines', 'p1'), { properties: { parameters: { scheduled: { type: 'String' } }, activities: [wait('W')] } });
  await ok('PUT', child('adf1', 'triggers', 'quarter'), { properties: { type: 'ScheduleTrigger',
    pipelines: [{ pipelineReference: ref('p1', 'PipelineReference'), parameters: { scheduled: '@trigger().scheduledTime' } }],
    typeProperties: { recurrence: { frequency: 'Minute', interval: 15, startTime: '2026-05-01T00:00:00Z', timeZone: 'UTC' } } } });
  assert.equal((await runner.tick()).length, 0, 'a stopped trigger does not fire');
  await ok('POST', `${child('adf1', 'triggers', 'quarter')}/start`);
  now = new Date('2026-05-01T10:10:00Z');
  assert.equal((await runner.tick()).length, 0);
  now = new Date('2026-05-01T10:31:00Z');
  const fired = await runner.tick();
  assert.deepEqual(fired.map(item => item.properties.ScheduleTime), ['2026-05-01T10:15:00.000Z', '2026-05-01T10:30:00.000Z']);
  const runIds = fired.map(item => item.triggeredPipelines.p1);
  const runs = await Promise.all(runIds.map(runId => runner.waitForRun(route('adf1'), runId)));
  assert.deepEqual(runs.map(run => run.parameters.scheduled), ['2026-05-01T10:15:00.000Z', '2026-05-01T10:30:00.000Z']);
  assert.ok(runs.every(run => run.status === 'Succeeded' && run.invokedBy.invokedByType === 'ScheduleTrigger' && run.invokedBy.name === 'quarter'));
  const triggerRuns = await ok('POST', `${factoryId('adf1')}/queryTriggerRuns`, window);
  assert.equal(triggerRuns.value.length, 2);
  assert.equal(triggerRuns.value[0].triggerType, 'ScheduleTrigger');
  const byTrigger = await ok('POST', `${factoryId('adf1')}/queryPipelineRuns`, { ...window, filters: [{ operand: 'TriggerName', operator: 'Equals', values: ['quarter'] }] });
  assert.equal(byTrigger.value.length, 2);

  await ok('POST', `${child('adf1', 'triggers', 'quarter')}/stop`);
  now = new Date('2026-05-01T12:00:00Z');
  assert.equal((await runner.tick()).length, 0);
  assert.equal((await management('DELETE', child('adf1', 'triggers', 'quarter'))).status, 200);
});

test('recurrence schedules follow hours, minutes, week days and month days in UTC', () => {
  const daily = { frequency: 'Day', interval: 1, startTime: '2026-01-01T00:00:00Z', schedule: { hours: [6, 18], minutes: [30] } };
  assert.equal(nextScheduleOccurrence(daily, new Date('2026-02-10T07:00:00Z')).toISOString(), '2026-02-10T18:30:00.000Z');
  assert.equal(nextScheduleOccurrence(daily, new Date('2026-02-10T18:30:00Z')).toISOString(), '2026-02-11T06:30:00.000Z');
  const weekly = { frequency: 'Week', interval: 1, startTime: '2026-01-01T00:00:00Z', schedule: { weekDays: ['Monday'], hours: [9], minutes: [0] } };
  assert.equal(nextScheduleOccurrence(weekly, new Date('2026-02-10T00:00:00Z')).toISOString(), '2026-02-16T09:00:00.000Z');
  const monthly = { frequency: 'Month', interval: 1, startTime: '2026-01-01T00:00:00Z', schedule: { monthDays: [-1], hours: [23], minutes: [0] } };
  assert.equal(nextScheduleOccurrence(monthly, new Date('2026-02-01T00:00:00Z')).toISOString(), '2026-02-28T23:00:00.000Z');
  const hourly = { frequency: 'Hour', interval: 2, startTime: '2026-01-01T00:00:00Z', schedule: { minutes: [0, 45] } };
  assert.equal(nextScheduleOccurrence(hourly, new Date('2026-01-01T01:00:00Z')).toISOString(), '2026-01-01T02:00:00.000Z');
  const bounded = { frequency: 'Hour', interval: 1, startTime: '2026-01-01T00:00:00Z', endTime: '2026-01-01T02:00:00Z' };
  assert.equal(nextScheduleOccurrence(bounded, new Date('2026-01-01T02:00:00Z')), null);
  assert.equal(nextScheduleOccurrence({ frequency: 'Day', interval: 1, startTime: '2026-03-01T08:00:00Z' }, new Date('2026-01-01T00:00:00Z')).toISOString(), '2026-03-01T08:00:00.000Z');
});
