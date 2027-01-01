// Runs inside the emulator's container, where the grader listens, as `node --input-type=module - <argument> < record.mjs`.
// `chain` prints the ID of the activity chain. A chain ID seals that chain and prints the sealed log with its receipt.
const grader = async (path, method = 'GET') => {
  const answer = await fetch(`http://127.0.0.1:${process.env.GLOBALSTACK_GRADER_PORT}/grader/v1/${path}`,
    { method, headers: { authorization: `Bearer ${process.env.GLOBALSTACK_GRADER_TOKEN}` } });
  if (!answer.ok) throw Error(`${path} answered ${answer.status}`);
  return answer.json();
};
const what = process.argv.at(-1);
if (what === 'chain') {
  process.stdout.write((await grader('summary')).activity.chainId);
} else {
  const receipt = await grader(`seal?chainId=${encodeURIComponent(what)}`, 'POST');
  const entries = [];
  let after = 0;
  do {
    const page = await grader(`seal/activity?limit=10000&after=${after}`);
    entries.push(...page.entries);
    after = page.nextAfter;
  } while (after !== null);
  const { activity } = await grader('summary');
  process.stdout.write(JSON.stringify({ chainId: what, receipt, refused: activity.refused.count, entries }));
}
