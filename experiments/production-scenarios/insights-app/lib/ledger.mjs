// Postgres-backed token budget per run window. A five-minute window and a
// ten-minute window may start at the same instant. Keep the duration on the
// reservation so a later settlement always updates the original window.
export function windowStart(now, windowSeconds) {
  if (!Number.isInteger(windowSeconds) || windowSeconds < 30) throw new Error('Invalid budget window');
  const ms = windowSeconds * 1000;
  return new Date(Math.floor(now.getTime() / ms) * ms);
}

export function nextWindow(now, windowSeconds) {
  return new Date(windowStart(now, windowSeconds).getTime() + windowSeconds * 1000);
}

export async function reserveTokens(db, { now = new Date(), windowSeconds, budget, estimate }) {
  if (!Number.isInteger(estimate) || estimate <= 0) throw new Error('Invalid token estimate');
  const window = windowStart(now, windowSeconds);
  await db.query('INSERT INTO token_ledger (window_start, budget, used, window_seconds) VALUES ($1, $2, 0, $3) ON CONFLICT (window_start, window_seconds) DO UPDATE SET budget = EXCLUDED.budget', [window, budget, windowSeconds]);
  const result = await db.query(
    'UPDATE token_ledger SET used = used + $2, reservations = reservations + 1, peak_admitted = GREATEST(peak_admitted, used + $2) WHERE window_start = $1 AND window_seconds = $3 AND used + $2 <= budget RETURNING used, budget',
    [window, estimate, windowSeconds]);
  if (!result.rowCount) {
    await db.query('UPDATE token_ledger SET refusals = refusals + 1 WHERE window_start = $1 AND window_seconds = $2', [window, windowSeconds]);
    return { granted: false, window, resumeAt: nextWindow(now, windowSeconds) };
  }
  return { granted: true, window, windowSeconds, reserved: estimate, used: result.rows[0].used };
}

// Actual usage replaces the estimate; a call that used more than reserved still counts in full.
export async function settleTokens(db, { window, windowSeconds, reserved, actual }) {
  const used = Number.isInteger(actual) && actual >= 0 ? actual : reserved;
  await db.query('UPDATE token_ledger SET used = GREATEST(0, used - $2 + $3), settled_tokens = settled_tokens + $3, largest_overrun = GREATEST(largest_overrun, $3 - $2) WHERE window_start = $1 AND window_seconds = $4', [window, reserved, used, windowSeconds]);
  return used;
}
