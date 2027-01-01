import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createActivityLog } from '../../apps/emulator/grader.mjs';
import { emulator, group } from '../../packages/conformance/src/support/limited-emulator.mjs';
import { alias, judge } from './check.mjs';
import { scenario } from './scenario.mjs';

const binary = process.env.AFTERSTATE_BINARY;
if (!binary) throw new Error('Set AFTERSTATE_BINARY to the Afterstate v0.2.0 Linux amd64 executable');

for (const [name, mode] of [['reset removes A', 'reset'], ['restore brings back A and removes B', 'resume']]) {
  test(`live: ${name}`, async t => {
    const decide = await judge(t, binary);
    const env = await emulator(t, { GLOBALSTACK_AZURE_ACCESS_TOKEN: alias() });
    await scenario(env, mode, decide);
  });
}

const ok = (status, json) => ({ status, json });
const missing = (code, message) => ok(404, { error: { code, message } });

// Only HTTP replies are supplied here. The scenario, activity log, evidence and judge are the real ones.
function fixture(change = '') {
  const log = createActivityLog();
  let account, available, table, saved, transitioned = false, hidden;
  let rows = new Map();
  const record = (listener, method, path, reply) => {
    const arrival = log.arrive({ listener, method, path });
    log.complete({ arrival: arrival.seq, listener, status: reply.status });
    return reply;
  };
  record('arm', 'PUT', `${group}?api-version=2022-09-01`, ok(201));
  return {
    async arm(method, path, version) {
      let reply;
      if (method === 'PUT') {
        if (path !== group) {
          available = true;
          account = path.split('/').at(-1);
        }
        reply = ok(201);
      } else if (method === 'POST') reply = ok(200, { keys: [{ value: 'dGVzdA==' }] });
      else reply = available ? ok(200, { properties: { provisioningState: 'Succeeded' } })
        : missing('ResourceGroupNotFound', "Resource group 'shape' could not be found.");
      return record('arm', method, `${path}?api-version=${version}`, reply);
    },
    async call(listener, method, path, host, body, headers) {
      assert.equal(listener, 'table');
      assert.equal(host, `${account}.table.core.windows.net`);
      assert.match(headers.authorization, new RegExp(`^SharedKeyLite ${account}:`));
      let reply;
      if (!available) reply = missing('ResourceNotFound', `The storage account '${account}' was not found.`);
      else if (method === 'POST' && path === '/Tables') {
        table = true;
        if (hidden) rows.set(hidden.RowKey, hidden);
        reply = ok(201);
      } else if (method === 'POST' || method === 'PUT') {
        const row = JSON.parse(body);
        rows.set(row.RowKey, row);
        reply = ok(method === 'POST' ? 201 : 204);
      } else if (path.includes('(')) {
        const key = /RowKey='([^']+)'/.exec(path)[1];
        reply = rows.has(key) ? ok(200, rows.get(key)) : missing('EntityNotFound', 'The specified entity does not exist.');
        if (transitioned && change === 'failed read') reply = ok(null);
        if (transitioned && change === 'wrong 404') reply = missing('TableNotFound', 'The table specified does not exist.');
      } else if (table) {
        reply = ok(200, { value: transitioned && change === 'disagreement' ? [] : [...rows.values()] });
        if (transitioned && change === 'continuation') reply.headers = { 'x-ms-continuation-NextRowKey': 'next' };
        if (transitioned && change === 'failed collection') reply = ok(503);
      } else reply = ok(404, { 'odata.error': { code: 'TableNotFound',
        message: { value: 'The table specified does not exist.\nRequestId:fixture\nTime:fixture' } } });
      return record(listener, method, path, reply);
    },
    async grader(target, method) {
      const url = new URL(target, 'http://localhost'), parts = url.pathname.split('/');
      if (target === '/summary') return ok(200, { faults: null, activity: { ...log.summary(), inFlight: 0 } });
      if (url.pathname === '/activity') {
        const page = log.page(Object.fromEntries([...url.searchParams].map(([key, value]) => [key, Number(value)])));
        if (transitioned && change === 'foreign chain') page.chainId = 'another-chain';
        if (transitioned && change === 'gap') page.entries.splice(1, 1);
        return ok(200, page);
      }
      if (method === 'PUT') {
        saved = new Map(rows);
        return ok(201, { name: parts[2], warnings: [] });
      }
      if (method === 'DELETE') return ok(200, { deleted: parts[2], count: 0 });
      assert.equal(method, 'POST');
      assert.equal(transitioned, false, 'expected one transition');
      transitioned = true;
      const restore = parts.at(-1) === 'restore', previousChain = log.restart();
      if (restore) {
        if (change === 'surviving B') saved.set([...rows.keys()][1], [...rows.values()][1]);
        if (change === 'missing A') saved.clear();
        if (change === 'changed A') saved.set([...rows.keys()][0], [...rows.values()][0]);
        rows = saved;
      } else {
        available = false;
        table = change === 'reset survivor';
        if (change === 'survivor after table recreation') [hidden] = rows.values();
        if (!table) rows.clear();
      }
      const marker = log.mark({ method, path: `/grader/v1${url.pathname}`, status: 200,
        operation: `GlobalStack/grader/${restore ? 'restore' : 'reset'}` });
      return ok(200, { previousChain, chainId: log.epoch(), head: marker.hash, complete: true,
        interruptedRequests: 0, warnings: [], notReset: [], faults: 'none', restored: restore ? parts[2] : undefined });
    },
  };
}

for (const [mode, change, message, reachesJudge = false] of [
  ['reset', '', null, true],
  ['resume', '', null, true],
  ['reset', 'reset survivor', 'entity A survived reset (Afterstate exit 1)', true],
  ['reset', 'survivor after table recreation', 'entity A survived reset (Afterstate exit 1)', true],
  ['resume', 'surviving B', 'post-snapshot entity B is still present'],
  ['resume', 'missing A', 'entity A was not restored (Afterstate exit 1)', true],
  ['resume', 'changed A', 'entity A was not restored (Afterstate exit 1)', true],
  ['resume', 'disagreement', 'Table collection mismatch'],
  ['resume', 'failed read', 'invalid Table point read (HTTP null)'],
  ['resume', 'wrong 404', 'invalid Table point read (HTTP 404)'],
  ['resume', 'failed collection', 'Table collection mismatch'],
  ['resume', 'continuation', 'Table collection mismatch'],
  ['reset', 'foreign chain', 'activity lineage mismatch'],
  ['reset', 'gap', 'activity lineage mismatch'],
]) {
  test(`offline: ${change || `clean ${mode}`}`, async t => {
    const decide = reachesJudge ? await judge(t, binary) : undefined;
    let submitted = 0;
    const run = scenario(fixture(change), mode, async (...args) => {
      submitted += 1;
      assert.ok(decide, 'invalid observations reached the judge');
      return decide(...args);
    });
    if (message) await assert.rejects(run, { message });
    else await run;
    assert.equal(submitted, Number(reachesJudge));
  });
}

test('offline: wrong binary checksum', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'afterstate-control-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const wrong = join(directory, 'wrong'), bytes = await readFile(binary);
  bytes[0] ^= 1;
  await writeFile(wrong, bytes);
  await assert.rejects(judge(t, wrong), { message: 'Afterstate binary checksum mismatch' });
});

test('offline: reject a nonzero judge exit and clean up its files', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'afterstate-control-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const temporary = process.env.TMPDIR;
  try {
    process.env.TMPDIR = directory;
    await t.test('invalid evidence', async child => {
      const decide = await judge(child, binary);
      await assert.rejects(decide({}), { message: 'Afterstate exit 2' });
    });
    assert.deepEqual(await readdir(directory), []);
  } finally {
    if (temporary === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = temporary;
  }
});
