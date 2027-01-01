import { createHash } from 'node:crypto';

export function verifyActivity(pages) {
  if (!Array.isArray(pages) || pages.length === 0) return { ok: false, count: 0, reason: 'no activity page was read' };
  const first = pages[0];
  const genesis = createHash('sha256').update(`globalstack-grader-activity:${first.chainId}`).digest('hex');
  if (first.genesis !== genesis) return { ok: false, count: 0, reason: 'the genesis hash does not match the chain ID' };
  const start = first.dropped > 0 ? first.lastDroppedHash : genesis;
  if (first.previousHash !== start) return { ok: false, count: 0, reason: 'the first page does not start at the genesis hash' };
  let hash = start, seq = null, count = 0;
  for (const page of pages) {
    if (page.chainId !== first.chainId) return { ok: false, count, reason: 'the chain ID changed between pages' };
    if (page.previousHash !== hash) return { ok: false, count, reason: 'a page does not continue from the page before' };
    for (const { hash: recorded, ...entry } of page.entries) {
      if (seq !== null && entry.seq !== seq + 1) return { ok: false, count, reason: `sequence gap after ${seq}` };
      hash = createHash('sha256').update(hash + JSON.stringify(entry)).digest('hex');
      if (hash !== recorded) return { ok: false, count, reason: `hash mismatch at sequence ${entry.seq}` };
      seq = entry.seq;
      count += 1;
    }
  }
  const last = pages.at(-1);
  if (last.nextAfter !== null) return { ok: false, count, reason: 'the last page is not the end of the log' };
  if (hash !== last.head) return { ok: false, count, reason: 'the last hash is not the head' };
  return { ok: true, count, head: hash };
}
