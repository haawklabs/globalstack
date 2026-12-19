// Pure comparison logic for the scenario regression gate.

// A final results file may exist even when teardown failed or the process was killed.
export function runnerFailure(exit, reported) {
  if (exit.timedOut) return 'runner timed out';
  if (reported) return reported;
  if (exit.signal) return `terminated by ${exit.signal}`;
  if (exit.code !== 0) return `exit code ${exit.code}`;
  return undefined;
}

// Collapses raw runner results into one state per check ID. A check repeated in a run
// passes only when every occurrence passed.
export function checkStates(results) {
  const states = new Map();
  for (const item of results ?? []) {
    if (!item || typeof item.id !== 'string') continue;
    const state = item.ok ? 'pass' : item.blocked ? 'blocked' : 'fail';
    const previous = states.get(item.id);
    if (!previous || previous === 'pass' || (previous === 'blocked' && state === 'fail')) states.set(item.id, previous === 'fail' ? 'fail' : state);
  }
  return states;
}

// Compares one scenario run with its baseline.
// baseline: { mustPass: string[] }; run: { states: Map, crashed?: string, cleanupVerified?: boolean }
export function compareScenario(baseline, run) {
  const mustPass = [...new Set(baseline?.mustPass ?? [])].sort();
  const regressions = [];
  for (const id of mustPass) {
    const state = run.states.get(id) ?? 'not-run';
    if (state !== 'pass') regressions.push({ id, state });
  }
  const known = new Set(mustPass);
  const newlyPassing = [...run.states].filter(([id, state]) => state === 'pass' && !known.has(id)).map(([id]) => id).sort();
  const failures = [];
  if (run.crashed) failures.push(`runner: ${run.crashed}`);
  if (run.cleanupVerified === false) failures.push('cleanup: leftover containers or resources after the run');
  const counts = { pass: 0, fail: 0, blocked: 0 };
  for (const state of run.states.values()) counts[state]++;
  return { ok: regressions.length === 0 && failures.length === 0, regressions, newlyPassing, failures, counts, baselineSize: mustPass.length };
}

// Builds the next baseline from a run: everything that passed. Refuses to drop checks
// that passed before unless explicitly allowed, so a baseline update cannot hide a regression.
export function nextBaseline(previous, run, { allowDrops = false } = {}) {
  const passing = [...run.states].filter(([, state]) => state === 'pass').map(([id]) => id);
  const dropped = (previous?.mustPass ?? []).filter(id => run.states.get(id) !== 'pass');
  if (dropped.length && !allowDrops) {
    const error = new Error(`Baseline update would drop ${dropped.length} previously passing check(s): ${dropped.slice(0, 10).join(', ')}`);
    error.dropped = dropped;
    throw error;
  }
  return { mustPass: [...new Set(passing)].sort() };
}
