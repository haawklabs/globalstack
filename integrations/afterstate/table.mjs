import { isDeepStrictEqual } from 'node:util';
import { tableAuthorization } from '../../packages/conformance/src/support/storage-http.mjs';
import { checked, requireCheck } from './check.mjs';
export function tableClient(env, account, key) {
  return (method, path, body) => {
    const date = new Date().toUTCString();
    return env.call('table', method, path, `${account}.table.core.windows.net`, JSON.stringify(body), {
      'x-ms-date': date, 'x-ms-version': '2023-11-03',
      authorization: tableAuthorization(account, key, new URL(path, 'http://localhost'), date),
      accept: 'application/json;odata=nometadata', 'content-type': 'application/json' });
  };
}
const fields = row => Object.fromEntries(Object.entries(row ?? {})
  .filter(([key]) => key !== 'Timestamp' && !key.startsWith('odata.')));
export async function readTable(call, table, entities, recreate = false) {
  const present = [], states = [];
  for (const [path, expected] of entities) {
    const { status, json } = await call('GET', path);
    if (status === 404 && json?.error?.code === 'EntityNotFound'
        && json.error.message === 'The specified entity does not exist.') states.push('absent');
    else {
      requireCheck(status === 200 && json?.PartitionKey === expected.PartitionKey && json.RowKey === expected.RowKey,
        `invalid Table point read (HTTP ${status})`);
      present.push(fields(json));
      states.push(isDeepStrictEqual(present.at(-1), expected) ? 'matching' : 'changed');
    }
  }
  const { status, json, headers } = await call('GET', table);
  if (recreate && !present.length && status === 404 && json?.['odata.error']?.code === 'TableNotFound'
      && /^The table specified does not exist\.\nRequestId:[^\n]+\nTime:[^\n]+$/.test(json['odata.error'].message?.value)) {
    checked(await call('POST', '/Tables', { TableName: table.slice(1) }), 'recreate Table fixture', 201);
    return readTable(call, table, entities);
  }
  requireCheck(status === 200 && !Object.keys(headers ?? {}).some(key => /^x-ms-continuation-/i.test(key))
    && Array.isArray(json?.value) && json.value.length === present.length
    && present.every(point => json.value.some(row => isDeepStrictEqual(point, fields(row)))), 'Table collection mismatch');
  return states;
}
