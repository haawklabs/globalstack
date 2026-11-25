// Per-ticket caps on agent steps, model requests and tokens. Requests may lower caps, never raise them.
export class BudgetExceeded extends Error {
  constructor(kind, used, limit) { super(`${kind} budget exhausted`); Object.assign(this, { kind, used, limit }); }
}

export function createBudget(limits, overrides = {}) {
  const caps = { ...limits };
  for (const [key, value] of Object.entries(overrides)) if (key in caps && Number.isInteger(value) && value > 0) caps[key] = Math.min(caps[key], value);
  const used = { maxSteps: 0, maxRequests: 0, maxTokens: 0 };
  const check = kind => { if (used[kind] > caps[kind]) throw new BudgetExceeded(kind, used[kind], caps[kind]); };
  return {
    caps: Object.freeze({ ...caps }), used,
    step() { used.maxSteps++; check('maxSteps'); },
    request() { used.maxRequests++; check('maxRequests'); },
    // Output tokens for the next call never exceed what is left of the token cap.
    remainingTokens() { return Math.max(0, caps.maxTokens - used.maxTokens); },
    tokens(usage) { used.maxTokens += Number(usage?.total_tokens ?? 0); check('maxTokens'); },
    snapshot() { return { caps: { ...caps }, used: { ...used } }; },
  };
}
