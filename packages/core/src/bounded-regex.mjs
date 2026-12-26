import vm from 'node:vm';

const context = vm.createContext(Object.create(null));
const script = new vm.Script('regex.test(value)');

/**
 * Tests a pattern that came from request data, such as a WAF match value or a schema `pattern`.
 * Returns null when the pattern is not valid, is longer than allowed, or does not finish in time.
 */
export function boundedRegexTest(source, flags, value, { timeoutMs = 100, maxPatternLength = 2048 } = {}) {
  if (typeof source !== 'string' || source.length > maxPatternLength) return null;
  let regex;
  try { regex = new RegExp(source, flags); } catch { return null; }
  context.regex = regex;
  context.value = String(value ?? '');
  // The only interruptible way to run a regular expression in Node: a backtracking pattern would otherwise hold the process.
  try { return script.runInContext(context, { timeout: timeoutMs }) === true; } catch { return null; } finally { context.regex = context.value = undefined; }
}

const callScript = new vm.Script('work()');

/**
 * Calls `work` and stops it, a regular expression in it included, when it runs longer than `timeoutMs`. Returns `{ value }`, or
 * null when it was stopped. `work` must be synchronous and may be cut at any statement: its `finally` blocks do not run then.
 */
export function boundedCall(work, timeoutMs) {
  context.work = work;
  try { return { value: callScript.runInContext(context, { timeout: timeoutMs }) }; } catch (error) {
    if (error?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return null;
    throw error;
  } finally { context.work = undefined; }
}
