// Optional evidence collection cannot hold up container decommissioning.
export async function retainBeforeContainerRemoval(retainLogs, context, { timeoutMs = 60000 } = {}) {
  if (!retainLogs) return;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) throw new TypeError('Invalid runtime-log collection timeout');
  let timer;
  try {
    await Promise.race([Promise.resolve().then(() => retainLogs(context)), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Native runtime-log collection deadline exhausted')), timeoutMs);
    })]);
  } catch (error) { return error; }
  finally { clearTimeout(timer); }
}
