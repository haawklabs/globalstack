import { setTimeout as delay } from 'node:timers/promises';
import { group, provider } from '../../packages/conformance/src/support/limited-emulator.mjs';
import { alias, checked, checkpoint, evidence, requireCheck, same } from './check.mjs';
import { readTable, tableClient } from './table.mjs';
const groupVersion = '2022-09-01';
const empty = value => Array.isArray(value) && value.length === 0;
export async function scenario(env, mode, judge) {
  const store = alias(), account = `as${alias().slice(0, 18)}`, table = `/Smoke${store}`;
  const kind = 'Microsoft.Storage/storageAccounts', resource = provider(`${kind}/${account}`);
  const snapshot = mode === 'resume' ? alias() : undefined;
  const a = { PartitionKey: alias(), RowKey: alias(), Payload: alias() };
  const later = { ...a, Payload: `later-${a.Payload}` }, b = { ...a, RowKey: `b-${a.RowKey}`, Payload: alias() };
  const path = ({ PartitionKey, RowKey }) => `${table}(PartitionKey='${PartitionKey}',RowKey='${RowKey}')`;
  const snapshotPath = `/snapshots/${snapshot}`, transition = snapshot ? `${snapshotPath}/restore` : '/reset';
  // Include the group created by emulator().
  const expected = [['arm', 'PUT', `${group}?api-version=${groupVersion}`, 201]];
  const track = async (listener, method, target, result) => {
    const reply = await result;
    expected.push([listener, method, target, reply.status]);
    return reply;
  };
  const arm = (method, target, body, version = target === group ? groupVersion : '2023-05-01') =>
    track('arm', method, `${target}?api-version=${version}`, env.arm(method, target, version, body));
  const grader = async (method, target, status = 200) => checked(await env.grader(target, method), 'grader request', status);
  let call;
  const provision = async () => {
    checked(await arm('PUT', resource, { location: 'eastus', kind: 'StorageV2',
      sku: { name: 'Standard_LRS' }, properties: {} }), 'create storage account', 200, 201, 202);
    for (let attempt = 1; ; attempt += 1) {
      const { properties } = checked(await arm('GET', resource), 'read storage account', 200) ?? {};
      if (properties?.provisioningState === 'Succeeded') break;
      requireCheck(attempt < 40 && ['Creating', 'ResolvingDns'].includes(properties?.provisioningState),
        'storage account did not finish provisioning');
      await delay(25);
    }
    const key = checked(await arm('POST', `${resource}/listKeys`), 'get storage key', 200)?.keys?.[0]?.value;
    requireCheck(typeof key === 'string' && key.length > 0, 'ARM did not return a storage key');
    const request = tableClient(env, account, key);
    call = (method, target, body) => track('table', method, target, request(method, target, body));
  };
  await provision();
  checked(await call('POST', '/Tables', { TableName: table.slice(1) }), 'create Table fixture', 201);
  checked(await call('POST', table, a), 'insert entity A', 201);
  const read = (...rows) => readTable(call, table, rows.map(row => [path(row), row]));
  requireCheck((await read(a))[0] === 'matching', 'preparation did not read entity A');
  if (snapshot) {
    const saved = await grader('PUT', snapshotPath, 201);
    requireCheck(saved?.name === snapshot && empty(saved.warnings), 'snapshot save was incomplete');
    checked(await call('PUT', path(later), later), 'replace entity A after snapshot', 204);
    checked(await call('POST', table, b), 'insert entity B', 201);
    requireCheck((await read(later, b)).every(state => state === 'matching'), 'pre-restore fixture mismatch');
  }
  const old = await checkpoint(grader, expected.splice(0));
  const receipt = await grader('POST', `${transition}?faults=clear`);
  requireCheck(receipt?.complete === true && receipt.interruptedRequests === 0
    && ['none', 'cleared'].includes(receipt.faults) && empty(receipt.warnings) && empty(receipt.notReset)
    && receipt.restored === snapshot, 'transition incomplete or wrong snapshot');
  requireCheck(receipt.chainId !== old.chainId && same(old, receipt.previousChain), 'transition lineage mismatch');
  let state, extra;
  if (snapshot) {
    [state, extra] = await read(a, b);
    requireCheck(extra === 'absent', 'post-snapshot entity B is still present');
  } else {
    const point = await call('GET', path(a)), { status, json } = await arm('GET', resource);
    const error = json?.error, groupName = group.split('/').at(-1);
    requireCheck(point.status === 404 && point.json?.error?.code === 'ResourceNotFound'
      && point.json.error.message === `The storage account '${account}' was not found.`,
    'Table account still available after reset');
    requireCheck(status === 404
      && (error?.code === 'ResourceGroupNotFound' && error.message === `Resource group '${groupName}' could not be found.`
        || error?.code === 'ResourceNotFound' && error.message ===
          `The Resource '${kind}/${account}' under resource group '${groupName}' was not found. `
          + 'For more details please go to https://aka.ms/ARMResourceNotFoundFix'),
    'ARM account still available after reset');
    checked(await arm('PUT', group, { location: 'eastus' }), 'recreate resource group', 200, 201);
    await provision();
    [state] = await readTable(call, table, [[path(a), a]], true);
  }
  await checkpoint(grader, expected, receipt, transition);
  if (snapshot) requireCheck((await grader('DELETE', snapshotPath))?.deleted === snapshot, 'snapshot cleanup failed');
  await judge(evidence(mode, store, a.RowKey, state),
    mode === 'reset' && state !== 'absent' ? 'entity A survived reset' :
      mode === 'resume' && state !== 'matching' ? 'entity A was not restored' : undefined);
}
