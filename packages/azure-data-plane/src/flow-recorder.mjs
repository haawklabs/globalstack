// Ring buffer of data-plane hops between resources, for the local portal's flow view.
// A hop is { at, from, to, kind, method, path, status, ms }; from/to are host names or labels such as 'client'.
export function createFlowRecorder({ limit = 2000 } = {}) {
  const hops = [], listeners = new Set();
  let sequence = 0;
  return {
    record(hop) {
      const entry = { seq: ++sequence, at: new Date().toISOString(), ...hop, path: String(hop.path ?? '').split('?')[0].slice(0, 200) };
      hops.push(entry);
      if (hops.length > limit) hops.shift();
      // Listeners are notified synchronously, so a pushed hop reaches subscribers in the same tick.
      for (const listener of listeners) { try { listener(entry); } catch { listeners.delete(listener); } }
      return entry;
    },
    // A call in progress is pushed to listeners at once but not stored; record() with the same id completes it.
    begin(hop) {
      const id = `f${++sequence}`;
      const entry = { phase: 'start', id, at: new Date().toISOString(), ...hop, path: String(hop.path ?? '').split('?')[0].slice(0, 200) };
      for (const listener of listeners) { try { listener(entry); } catch { listeners.delete(listener); } }
      return id;
    },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    list({ after = 0 } = {}) { return hops.filter(hop => hop.seq > after); },
    clear() { hops.length = 0; },
  };
}

// Records a hop once the response has finished, with its status and duration.
export function recordOnFinish(flow, res, hop) {
  if (!flow) return;
  const started = Date.now(), id = flow.begin?.(hop);
  const done = () => flow.record({ ...hop, id, status: res.writableFinished ? res.statusCode : 0, ms: Date.now() - started });
  res.once('close', done);
}
