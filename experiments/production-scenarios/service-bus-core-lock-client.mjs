import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { isIP } from 'node:net';

// All that java gets of the environment. A version manager may choose another java by variables that are left out.
export const clientEnvironment = env => ({ PATH: env.PATH, LANG: 'C.UTF-8' });

// Live handles are bounded process/session references. The broker owns every
// durable message and transaction, including recovery after process loss.
export function createCorePeekLockClient({ classpath, host, queue, credentials, lockMs = 60000,
  timeoutMs = 15000, maxLocks = 8, retainPrivate = async () => {} }) {
  assert.equal(typeof classpath, 'string'); assert.ok(classpath.startsWith('/'));
  assert.equal(isIP(host), 4);
  assert.match(queue, /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,259}$/);
  assert.ok(Number.isInteger(lockMs) && lockMs >= 1000 && lockMs <= 60000);
  assert.ok(Number.isInteger(maxLocks) && maxLocks >= 1 && maxLocks <= 8);
  assert.ok(Number.isInteger(timeoutMs) && timeoutMs >= 1000 && timeoutMs <= 20000);
  assert.ok(typeof credentials?.ARTEMIS_USER === 'string' && typeof credentials?.ARTEMIS_PASSWORD === 'string');
  const active = new Set(), captures = new Set(), warm = []; let disposed = false, captureFailed = false, warming = false, warmTimer;
  async function prepare() {
    assert.ok(!disposed && active.size < maxLocks, 'Core receive admission exhausted');
    const child = spawn('java', ['-Xms16m', '-Xmx128m', '-XX:MaxDirectMemorySize=64m', '-XX:ActiveProcessorCount=1',
      '-cp', classpath, 'PeekLockSession', host, queue, `${queue}-dlq`, String(lockMs), '--await-receive'], {
      env: { ...clientEnvironment(process.env), ARTEMIS_USER: credentials.ARTEMIS_USER,
        ARTEMIS_PASSWORD: credentials.ARTEMIS_PASSWORD }, stdio: ['pipe', 'pipe', 'pipe'] });
    const handle = { child, state: 'receiving', records: [], waiters: new Set(), bytes: 0, buffer: '', stderr: '',
      exit: undefined, transportError: undefined };
    active.add(handle);
    const notify = () => { for (const waiter of [...handle.waiters]) waiter(); };
    const exited = new Promise(resolve => child.once('close', (code, signal) => {
      handle.exit = { code, signal }; handle.state = 'closed'; active.delete(handle); notify(); resolve(handle.exit);
    }));
    child.once('error', error => { handle.transportError = error; notify(); });
    child.stdin.on('error', error => { handle.transportError = error; notify(); });
    child.stderr.on('data', chunk => { handle.stderr = (handle.stderr + chunk.toString()).slice(-65536); });
    child.stdout.on('data', chunk => {
      handle.bytes += chunk.length;
      if (handle.bytes > 1024 ** 2) { handle.transportError = Error('Core transport output limit exceeded'); child.kill('SIGKILL'); notify(); return; }
      handle.buffer += chunk.toString();
      for (;;) {
        const end = handle.buffer.indexOf('\n'); if (end < 0) break;
        const line = handle.buffer.slice(0, end); handle.buffer = handle.buffer.slice(end + 1);
        if (!line.startsWith('{')) continue;
        try { handle.records.push(JSON.parse(line)); }
        catch { handle.transportError = Error('Invalid Core transport record'); child.kill('SIGKILL'); }
      }
      notify();
    });
    async function waitFor(predicate, deadline) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => finish(Error('Core transport deadline exceeded')), Math.max(1, deadline - Date.now()));
        const finish = (error, value) => { clearTimeout(timer); handle.waiters.delete(check); error ? reject(error) : resolve(value); };
        const check = () => {
          const value = predicate();
          if (value) finish(null, value);
          else if (handle.transportError || handle.exit) finish(handle.transportError ?? Error('Core process exited without the required acknowledgement'));
        };
        handle.waiters.add(check); check();
      });
    }
    async function terminate(signal = 'SIGTERM') {
      if (!handle.exit) child.kill(signal);
      let timer;
      try { await Promise.race([exited, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Core process termination unconfirmed')), 5000); })]); }
      finally { clearTimeout(timer); }
    }
    handle.dispose = async () => {
      if (handle.exit) return;
      child.stdin.end();
      try { await waitFor(() => handle.exit, Date.now() + timeoutMs); }
      catch { await terminate('SIGKILL'); }
    };
      // Raw stderr is operator evidence only. No broker credential is returned
      // through a public result or forwarded to the workload.
      const capture = exited.then(() => retainPrivate({ kind: 'core-session-process', queue, exit: handle.exit,
        stderr: handle.stderr, records: handle.records }));
      captures.add(capture);
      void capture.then(() => captures.delete(capture), () => { captures.delete(capture); captureFailed = true; });

    try { await waitFor(() => handle.records.find(record => record.ready), Date.now() + timeoutMs); }
    catch (error) { await handle.dispose(); throw error; }
    handle.state = 'ready';
    return { handle, receive: async () => {
      child.stdin.write('receive\n');
    try {
      const initial = await waitFor(() => handle.records.find(record => record.received || record.empty), Date.now() + timeoutMs);
      if (initial.empty) { await waitFor(() => handle.exit, Date.now() + timeoutMs); return null; }
      assert.match(initial.encodedAmqp, /^[A-Za-z0-9+/]+={0,2}$/);
      assert.ok(Buffer.from(initial.encodedAmqp, 'base64').length <= 524288);
      assert.ok(Number.isSafeInteger(initial.lockedUntil) && initial.lockedUntil > Date.now());
      assert.ok(Number.isSafeInteger(initial.deliveryCount) && initial.deliveryCount >= 1);
      handle.state = 'locked';
      return { processId: child.pid, encodedAmqp: initial.encodedAmqp, brokerMessageId: initial.brokerMessageId,
        lockedUntil: initial.lockedUntil, deliveryCount: initial.deliveryCount,
        async settle(operation, metadata = {}) {
          assert.ok(!disposed && handle.state === 'locked' && Date.now() < initial.lockedUntil, 'Core delivery lock is no longer usable');
          assert.ok(['complete', 'abandon', 'deadLetter'].includes(operation));
          if (operation === 'deadLetter') assert.ok(typeof metadata.reason === 'string' && metadata.reason.length > 0
            && metadata.reason.length <= 1024 && typeof metadata.description === 'string' && metadata.description.length <= 4096);
          handle.state = 'settling';
          const line = JSON.stringify({ operation, ...(operation === 'deadLetter' ? { reason: metadata.reason, description: metadata.description } : {}) }) + '\n';
          child.stdin.end(line);
          try {
            const result = await waitFor(() => handle.records.find(record => operation === 'abandon'
              ? record.abandoned && record.rollbackConfirmed : record.commitConfirmed && record.operation === operation), Date.now() + timeoutMs);
            await waitFor(() => handle.exit, Date.now() + timeoutMs);
            return { ...result, processExit: handle.exit };
          } catch (error) {
            error.commitIndeterminate = handle.records.some(record => record.settlementSubmitted)
              && !handle.records.some(record => record.commitConfirmed);
            await handle.dispose(); throw error;
          }
        },
        async waitExpired() { const result = await waitFor(() => handle.records.find(record => record.expired && record.rollbackConfirmed),
          initial.lockedUntil + timeoutMs); await waitFor(() => handle.exit, Date.now() + timeoutMs); return result; },
        async disconnectAbruptly() { await terminate('SIGKILL'); return handle.exit; },
        close: handle.dispose,
      };
    } catch (error) { await handle.dispose(); throw error; }
    } };
  }
  async function receive() {
    assert.ok(!disposed, 'Core client is disposed');
    let prepared;
    while (warm.length && !prepared) { const next = warm.shift(); if (!next.handle.exit) prepared = next; }
    prepared ??= await prepare();
    return prepared.receive();
  }
  async function prewarm(count = maxLocks, { maintain = false } = {}) {
    assert.ok(Number.isInteger(count) && count >= 1 && count <= maxLocks);
    const prepared = await Promise.all(Array.from({ length: count }, () => prepare()));
    warm.push(...prepared);
    if (maintain) {
      assert.ok(!warmTimer, 'Only one maintained warm pool is supported');
      warmTimer = setInterval(() => {
        if (disposed || warming) return;
        for (let index = warm.length - 1; index >= 0; index--) if (warm[index].handle.exit) warm.splice(index, 1);
        const needed = Math.min(count - warm.length, maxLocks - active.size);
        if (needed <= 0) return;
        warming = true;
        void prewarm(needed).catch(() => { if (!disposed) captureFailed = true; }).finally(() => { warming = false; });
      }, 200);
      warmTimer.unref();
    }
  }

  return { receive, prewarm, get activeCount() { return active.size; },
    async dispose() { disposed = true; clearInterval(warmTimer); const results = await Promise.allSettled([...active].map(handle => handle.dispose()));
      const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
      await Promise.allSettled([...captures]);
      if (captureFailed) errors.push(Error('Core process evidence retention failed'));
      if (errors.length) throw new AggregateError(errors, 'Core delivery process cleanup incomplete');
      assert.equal(active.size, 0); } };
}
