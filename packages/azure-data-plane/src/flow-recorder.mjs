// Ring buffer of data-plane hops between resources, for the local portal's flow view and /_globalstack/calls.
// A hop is { at, from, to, kind, method, path, status, ms }; from/to are host names or labels such as 'client'.
export function createFlowRecorder({ limit = 2000 } = {}) {
  const hops = [], running = new Map(), coverage = new Set(), listeners = new Set();
  // The system clock can step back, which would put a new call before an earlier time. This one goes on from where it was.
  let latest = 0, ahead = 0;
  const now = () => {
    const time = Date.now();
    if (time + ahead < latest) ahead = latest - time;
    return latest = time + ahead;
  };
  let sequence = 0, wholeFrom = now();
  const lose = hop => { wholeFrom = Math.max(wholeFrom, Date.parse(hop.at) + 1); };
  const entryOf = hop => ({ at: new Date(now()).toISOString(), ...hop, from: plainHost(hop.from), to: plainHost(hop.to), path: askedPath(hop.path).slice(0, 200) });
  // Listeners are notified synchronously, so a pushed hop reaches subscribers in the same tick.
  const notify = entry => { for (const listener of listeners) { try { listener(entry); } catch { listeners.delete(listener); } } };
  return {
    now,
    // Each part that records calls adds a function: source => [[target, since]], the hosts to which it records every call of the source, and from when.
    coverage,
    targetsOf: source => [...coverage].flatMap(part => part(splitHost(source).name)),
    // The time from which every call between the two is recorded. Infinity when that is not so now.
    coveredFrom(source, target) { return Math.min(...this.targetsOf(source).filter(([host]) => sameHost(host, target)).map(([, since]) => since)); },
    // Every call that began at or after this time is listed.
    wholeFrom: () => wholeFrom,
    running: () => [...running.values()],
    record(hop) {
      const entry = { seq: ++sequence, ...entryOf(hop) };
      running.delete(hop.id);
      hops.push(entry);
      if (hops.length > limit) lose(hops.shift());
      notify(entry);
      return entry;
    },
    // A call in progress is pushed to listeners at once and kept apart; record() with the same id completes it.
    begin(hop) {
      const id = `f${++sequence}`, entry = { phase: 'start', id, ...entryOf(hop) };
      running.set(id, entry);
      if (running.size > limit) { const [oldest, dropped] = running.entries().next().value; running.delete(oldest); lose(dropped); }
      notify(entry);
      return id;
    },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    list({ after = 0 } = {}) { return hops.filter(hop => hop.seq > after); },
  };
}

/** Begins a hop. The function it returns records the hop with a status, once. */
export function startHop(flow, hop) {
  if (!flow) return () => {};
  const started = flow.now(), id = flow.begin(hop);
  let done = false;
  return status => {
    if (done) return;
    done = true;
    flow.record({ ...hop, id, status, ms: flow.now() - started });
  };
}

// Records a hop once the response has finished, with its status and duration.
export function recordOnFinish(flow, res, hop) {
  const finish = startHop(flow, hop), done = () => finish(res.writableFinished ? res.statusCode : 0);
  // The client can have left before the hop began.
  if (res.closed) done(); else res.once('close', done);
}

/** The path that a request target asks for: without scheme, host and query, and with dot segments resolved. */
export function askedPath(target) {
  // Most paths need no parsing, which is slower.
  const [, plain] = /^(\/[\w/-]*)(?:\?|$)/.exec(target) ?? [];
  if (plain) return plain;
  const path = String(target ?? '').replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '').replace(/^\//, '')
    // Node gives each byte above 127 as one character.
    .replace(/[\x80-\xff]/g, byte => `%${byte.charCodeAt(0).toString(16)}`);
  return new URL(`http://host/${path}`).pathname;
}

/** A host in lower case and without the trailing dot of a full name. */
export const plainHost = host => String(host).toLowerCase().replace(/\.(?=:\d+$|$)/, '');

const splitHost = host => {
  const [, name, port] = /^(.*?)(?::(\d+))?$/.exec(plainHost(host));
  return { name: ['127.0.0.1', '[::1]'].includes(name) ? 'localhost' : name, port: ['80', '443'].includes(port) ? undefined : port };
};
/** True when two hosts can be the same: a port counts only when both have one that is not a default. */
export function sameHost(left, right) {
  const a = splitHost(left), b = splitHost(right);
  return a.name === b.name && (!a.port || !b.port || a.port === b.port);
}

/** Covers the hosts wired for an app, except those reached over a protocol that is not recorded. Returns the part, to remove it with. */
export function coverApp(flow, app, hosts, untracked) {
  const since = flow?.now(), targets = hosts.filter(host => !untracked.includes(host)).map(host => [host, since]);
  // An app can be named 'client'.
  const part = source => (source === app && app !== 'client' ? targets : []);
  flow?.coverage.add(part);
  return part;
}
