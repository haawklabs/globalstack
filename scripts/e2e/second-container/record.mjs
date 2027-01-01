// Collect inside the emulator and verify on the host before piping the record to the grader.

const deadline = AbortSignal.timeout(45_000);
const maxBytes = 32 * 1024 * 1024;
let bytes = 0;
let category = 'response';

async function verify(file, expectedChain) {
  const { open } = await import('node:fs/promises');
  const { verifyActivity } = await import('../../evaluation/verify-activity.mjs');
  const input = await open(file);
  const chunks = [];
  for await (const chunk of input.createReadStream()) {
    bytes += chunk.length;
    if (bytes > maxBytes) {
      category = 'size';
      throw Error();
    }
    chunks.push(chunk);
  }
  const { chainId, receipt, pages, inventory, refused } = JSON.parse(Buffer.concat(chunks));
  category = 'chain';
  const chain = verifyActivity(pages);
  if (chainId !== expectedChain || !chain.ok || chain.count !== receipt.count || chain.head !== receipt.head || pages.length > 128
      || pages.some(page => page.dropped !== 0 || page.chainId !== chainId || page.genesis !== receipt.genesis
          || page.head !== receipt.head || page.count !== receipt.count)) throw Error();
  const entries = pages.flatMap(page => page.entries);
  const seal = entries.at(-1);
  category = 'seal';
  if (typeof seal.time !== 'string' || receipt.sealed !== seal.time || receipt.chainId !== chainId
      || ['drained', 'cut', 'refused', 'resources', 'stateHash', 'unfinished', 'unrecordedWrites'].some(key => seal[key] !== receipt[key])) throw Error();
  process.stdout.write(JSON.stringify({ chainId, receipt, entries, inventory, refused }));
}

const grader = async (path, method = 'GET') => {
  category = 'response';
  const answer = await fetch(`http://127.0.0.1:${process.env.GLOBALSTACK_GRADER_PORT}/grader/v1/${path}`, {
    method, redirect: 'error', signal: AbortSignal.any([deadline, AbortSignal.timeout(15_000)]),
    headers: { authorization: `Bearer ${process.env.GLOBALSTACK_GRADER_TOKEN}` },
  });
  if (!answer.ok) throw Error(`Grader answered ${answer.status}`);
  const chunks = [];
  for await (const chunk of answer.body) {
    bytes += chunk.length;
    if (bytes > maxBytes) { category = 'size'; throw Error(); }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks));
};

try {
  const what = process.argv.at(-1);
  if (process.argv[2] === '--verify') {
    await verify(process.argv[3], what);
  } else if (what === 'chain') {
    const { activity } = await grader('summary');
    if (!/^[0-9a-f-]{36}$/i.test(activity.chainId)) throw Error('Invalid grader chain ID');
    process.stdout.write(activity.chainId);
  } else {
    const receipt = await grader(`seal?chainId=${encodeURIComponent(what)}`, 'POST');
    category = 'receipt';
    if (!Number.isSafeInteger(receipt.count) || receipt.count < 1 || receipt.count > 200_000) throw Error('Invalid activity count');
    const pages = [];
    let after = 0;
    let previousHash = receipt.genesis;
    if (receipt.chainId !== what) throw Error('Invalid activity genesis');
    while (after !== null) {
      category = 'page-limit';
      if (pages.length >= 128) throw Error();
      const page = await grader(`seal/activity?limit=10000&after=${after}`);
      category = 'genesis';
      if (page.chainId !== what || page.genesis !== receipt.genesis) throw Error();
      category = 'head';
      if (page.head !== receipt.head) throw Error();
      category = 'page';
      if (page.dropped !== 0 || page.previousHash !== previousHash || page.count !== receipt.count
          || !Array.isArray(page.entries) || page.entries.length === 0 || page.entries.length > 10_000) {
        throw Error('Incomplete activity page');
      }
      category = 'cursor';
      const last = after + page.entries.length;
      if (last > receipt.count || page.nextAfter !== (last === receipt.count ? null : last)) {
        throw Error('Activity cursor did not advance');
      }
      pages.push(page);
      previousHash = page.entries.at(-1).hash;
      after = page.nextAfter;
    }
    // One item is sufficient to disprove an empty baseline.
    const inventory = await grader('seal/resources?limit=1');
    const { activity } = await grader('summary');
    const output = JSON.stringify({ chainId: what, receipt, refused: activity.refused.count, pages, inventory });
    category = 'size';
    if (Buffer.byteLength(output) > maxBytes) throw Error();
    process.stdout.write(output);
  }
} catch {
  console.error(`grader: evidence failed (${category})`);
  process.exitCode = 1;
}
