import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import rhea from 'rhea';
import { createServiceBusReceiveLinks } from '../../azure-data-plane/src/service-bus-receive-links.mjs';

const tick = () => new Promise(done => setImmediate(done));
async function until(check) { for (let i = 0; i < 100; i++) { if (check()) return; await tick(); } assert.fail('Expected asynchronous transition was not observed'); }
function sender() {
  return { source: { address: 'owned-queue' }, credit: 1,
    connection: { flushes: 0, _register() { this.flushes++; } },
    remote: { attach: { snd_settle_mode: 0, rcv_settle_mode: 1 } }, local: { attach: {} },
    sendable() { return this.credit > 0; }, set_drained(value) { this.drained = value; },
    close(error) { this.error = error; },
    send() { this.credit--; return this.delivery = { update(settled, state) { this.confirmation = { settled, state }; } }; } };
}
function handle() {
  return { lockedUntil: Date.now() + 10000, deliveryCount: 1,
    encodedAmqp: rhea.message.encode({ body: Buffer.from('contract') }).toString('base64'),
    async settle() { return { commitConfirmed: true }; }, async close() { this.closed = true; } };
}

test('concurrent authorization cannot exceed admission and releasing capacity wakes another link', async () => {
  const container = new EventEmitter(), generation = { principal: 'owned', queue: {}, namespace: {} };
  let release, acquisitions = 0;
  const blocked = new Promise(done => { release = done; });
  const receiver = createServiceBusReceiveLinks({ container, hostname: 'owned.servicebus.windows.net', maxLocks: 1,
    authorize: async () => { await blocked; return generation; }, receive: async () => { acquisitions++; return handle(); } });
  const first = sender(), second = sender();
  receiver.open(first, {}); receiver.open(second, {});
  container.emit('sendable', { sender: first }); container.emit('sendable', { sender: second }); release();
  await until(() => first.delivery);
  assert.equal(acquisitions, 1); assert.equal(second.delivery, undefined);
  first.delivery.remote_state = {};
  container.emit('accepted', { sender: first, delivery: first.delivery });
  await until(() => second.delivery);
  assert.equal(acquisitions, 2); assert.deepEqual(first.delivery.confirmation, { settled: true, state: rhea.message.accepted().described() });
  await receiver.dispose();
});

test('drain arriving during the final authorization prevents transfer and closes the acquired handle', async () => {
  const container = new EventEmitter(), generation = { principal: 'owned', queue: {}, namespace: {} };
  let authorizations = 0, release;
  const blocked = new Promise(done => { release = done; }), acquired = handle();
  const receiver = createServiceBusReceiveLinks({ container, hostname: 'owned.servicebus.windows.net',
    authorize: async () => { if (++authorizations === 2) await blocked; return generation; }, receive: async () => acquired });
  const link = sender(); receiver.open(link, {}); container.emit('sendable', { sender: link });
  await until(() => authorizations === 2);
  link._draining = true; container.emit('sender_flow', { sender: link }); release();
  await until(() => acquired.closed);
  assert.equal(link.delivery, undefined); assert.equal(link.drained, true);
  assert.ok(link.connection.flushes > 0);
  await receiver.dispose();
});

test('drain arriving during initial authorization returns unused credit without acquiring a message', async () => {
  const container = new EventEmitter(), generation = { principal: 'owned', queue: {}, namespace: {} };
  let release, authorizing = false, acquisitions = 0;
  const blocked = new Promise(done => { release = done; });
  const receiver = createServiceBusReceiveLinks({ container, hostname: 'owned.servicebus.windows.net',
    authorize: async () => { authorizing = true; await blocked; return generation; },
    receive: async () => { acquisitions++; return handle(); } });
  const link = sender(); receiver.open(link, {}); container.emit('sendable', { sender: link });
  await until(() => authorizing);
  link._draining = true; container.emit('sender_flow', { sender: link }); release();
  await until(() => link.drained);
  assert.equal(acquisitions, 0); assert.equal(link.delivery, undefined);
  assert.ok(link.connection.flushes > 0);
  await receiver.dispose();
});


test('drain acknowledges before acquisition completes and new credit cannot transfer its cancelled handle', async () => {
  const container = new EventEmitter(), generation = { principal: 'owned', queue: {}, namespace: {} };
  let release, acquisitions = 0;
  const blocked = new Promise(done => { release = done; }), late = handle(), current = handle();
  const receiver = createServiceBusReceiveLinks({ container, hostname: 'owned.servicebus.windows.net', maxLocks: 1,
    authorize: async () => generation,
    receive: async () => { if (++acquisitions === 1) { await blocked; return late; } return current; } });
  const link = sender(); receiver.open(link, {}); container.emit('sendable', { sender: link });
  await until(() => acquisitions === 1);
  link._draining = true; container.emit('sender_flow', { sender: link });
  assert.equal(link.drained, true); assert.equal(late.closed, undefined);
  link._draining = false; container.emit('sender_flow', { sender: link });
  assert.equal(acquisitions, 1); release();
  await until(() => link.delivery);
  assert.equal(late.closed, true); assert.equal(current.closed, undefined);
  assert.equal(acquisitions, 2);
  await receiver.dispose();
});


test('session-only closure releases its backend handles without closing another session', async () => {
  const container = new EventEmitter(), generation = { principal: 'owned', queue: {}, namespace: {} };
  const handles = [handle(), handle()]; let calls = 0;
  const receiver = createServiceBusReceiveLinks({ container, hostname: 'owned.servicebus.windows.net',
    authorize: async () => generation, receive: async () => handles[calls++] });
  const first = sender(), second = sender(); first.session = {}; second.session = {};
  receiver.open(first, {}); receiver.open(second, {});
  container.emit('sendable', { sender: first }); container.emit('sendable', { sender: second });
  await until(() => first.delivery && second.delivery);
  container.emit('session_close', { session: first.session });
  await until(() => handles[0].closed);
  assert.equal(handles[1].closed, undefined);
  await receiver.dispose(); assert.equal(handles[1].closed, true);
});
