import { execFile } from 'node:child_process';
import { hash, randomBytes } from 'node:crypto';
import { constants, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { activityRequests, verifyActivityPage } from '../../apps/emulator/grader.mjs';

const pin = 'a8a6624b49f5a75ae41ca4eef9ce8bcea968fb1012ab2946f93ae7a2f4d0f60b';
export const alias = () => randomBytes(16).toString('hex');
export function requireCheck(ok, message) { if (!ok) throw new Error(message); }
export function checked({ status, json }, label, ...statuses) {
  requireCheck(statuses.includes(status), `${label} failed (HTTP ${status})`);
  return json;
}
export async function judge(t, binary) {
  const asset = await open(binary, constants.O_RDONLY | constants.O_NONBLOCK);
  const bytes = Buffer.alloc(6073588);
  try {
    const stat = await asset.stat();
    requireCheck(stat.isFile() && stat.size === bytes.length, 'unexpected Afterstate asset type or size');
    requireCheck((await asset.read(bytes)).bytesRead === bytes.length && hash('sha256', bytes) === pin,
      'Afterstate binary checksum mismatch');
  } finally { await asset.close(); }
  const directory = await mkdtemp(join(tmpdir(), 'afterstate-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const executable = join(directory, 'afterstate'), input = join(directory, 'evidence.json');
  await writeFile(executable, bytes, { flag: 'wx', mode: 0o700 });
  return async (evidence, violation) => {
    await writeFile(input, JSON.stringify(evidence), { flag: 'wx', mode: 0o600 });
    const { stdout } = await promisify(execFile)(executable, ['evaluate-application', '--input', input], {
      cwd: directory, env: {}, timeout: 3000, maxBuffer: 16384,
    }).catch(({ code }) => {
      const reason = code === 1 && violation ? `${violation} (Afterstate exit 1)`
        : Number.isInteger(code) ? `Afterstate exit ${code}` : 'Afterstate execution failed';
      throw new Error(reason);
    });
    const report = JSON.parse(stdout);
    requireCheck(report?.status === 'pass' && report.execution === 'complete', 'Afterstate did not pass');
  };
}
export function evidence(operation, store, record, state) {
  const contract = { version: 'afterstate/application/v1', operation, probe: 'database_record',
    expectation: operation === 'reset' ? 'remove' : 'retain' };
  const binding = { session: alias(), attempt: alias(), contract: hash('sha256', JSON.stringify(contract)), store, record };
  const step = (sequence, phase, observed) => ({
    binding: { ...binding, sequence, phase }, status: 'complete',
    observations: observed ? [{ continuity: 'verified', state: observed }] : [],
  });
  return { version: contract.version, contract, store, record, prepared: step(1, 'prepared', 'matching'),
    transition: step(2, 'transitioned'), observed: step(3, 'observed', state), cleanup: step(4, 'cleaned') };
}
export const same = (a, b) => a && b && a.chainId === b.chainId && a.head === b.head && a.count === b.count;
export async function checkpoint(grader, expected, receipt, transition) {
  const size = expected.length * 2 + Number(Boolean(receipt));
  const page = await grader('GET', `/activity?limit=${size}&maxBytes=64000`);
  const { activity, faults } = (await grader('GET', '/summary')) ?? {};
  requireCheck(same(activity, page) && faults === null && activity.inFlight === 0 && activity.handlerFailed === 0
    && activity.unrecordedWrites === 0 && activity.refused?.count === 0
    && page.previousHash === page.genesis && page.genesis === hash('sha256', `globalstack-grader-activity:${page.chainId}`)
    && (receipt ? same(page.resetFrom, receipt.previousChain) : page.resetFrom === null)
    && page.count === size && page.dropped === 0 && page.nextAfter === null && Array.isArray(page.entries)
    && page.entries.length === size && page.entries.every((entry, i) => entry?.seq === i + 1)
    && verifyActivityPage(page), 'activity lineage mismatch');
  if (receipt) {
    const [marker] = page.entries;
    requireCheck(page.chainId === receipt.chainId && marker.hash === receipt.head && marker.phase === 'marker'
      && marker.listener === 'grader' && marker.method === 'POST' && marker.status === 200
      && marker.path === `/grader/v1${transition}`
      && marker.operation === `GlobalStack/grader/${transition.split('/').at(-1)}`, 'transition lineage mismatch');
  }
  const { requests, orphans } = activityRequests(receipt ? page.entries.slice(1) : page.entries);
  requireCheck(!orphans && requests.length === expected.length && requests.every((r, i) =>
    r.completedSeq === r.seq + 1 && !r.truncated && !r.truncatedFields && !r.unfinished && !r.handlerFailed && !r.limit
    && !r.faults?.length && [r.listener, r.method, r.path, r.status].every((value, j) => value === expected[i][j])),
  'activity request mismatch');
  return page;
}
