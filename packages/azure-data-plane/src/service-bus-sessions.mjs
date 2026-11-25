import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

const durationMs = value => {
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/.exec(value ?? '');
  if (!match || !match.slice(1).some(Boolean)) return 60000;
  return ((Number(match[1] ?? 0) * 60 + Number(match[2] ?? 0)) * 60 + Number(match[3] ?? 0)) * 1000;
};

export class ServiceBusSessionError extends Error {
  constructor(condition, description) { super(description); this.condition = condition; }
}

// In-memory broker for session-enabled queues. Each session is locked by one
// owner at a time, delivers in enqueue order and keeps its own state blob.
export function createServiceBusSessionStore({ now = () => Date.now() } = {}) {
  const queues = new Map();
  let sequence = 0;
  function queue(name, resource) {
    if (!queues.has(name)) queues.set(name, { sessions: new Map(), deadLetter: [], lockMs: 60000, maxDeliveryCount: 10 });
    const entry = queues.get(name);
    if (resource) {
      entry.lockMs = Math.min(durationMs(resource.properties?.lockDuration), 300000);
      entry.maxDeliveryCount = resource.properties?.maxDeliveryCount ?? 10;
    }
    return entry;
  }
  function session(entry, id) {
    if (!entry.sessions.has(id)) entry.sessions.set(id, { id, messages: [], inflight: new Map(), owner: null, lockedUntil: 0, state: null });
    return entry.sessions.get(id);
  }
  function expire(entry, item) {
    if (item.owner && item.lockedUntil <= now()) release(entry, item);
  }
  function release(entry, item) {
    const returned = [...item.inflight.values()].sort((a, b) => a.sequenceNumber - b.sequenceNumber);
    item.inflight.clear();
    for (const message of returned.reverse()) returnOrDeadLetter(entry, item, message, true);
    item.owner = null; item.lockedUntil = 0;
  }
  function returnOrDeadLetter(entry, item, message, front) {
    if (message.deliveryCount >= entry.maxDeliveryCount) {
      entry.deadLetter.push({ ...message, deadLetterReason: 'MaxDeliveryCountExceeded',
        deadLetterDescription: `Message could not be consumed after ${entry.maxDeliveryCount} delivery attempts.` });
    } else if (front) item.messages.unshift(message);
    else item.messages.push(message);
  }
  function owned(queueName, sessionId, owner) {
    const entry = queue(queueName), item = entry.sessions.get(sessionId);
    if (!item) throw new ServiceBusSessionError('com.microsoft:session-lock-lost', 'The session lock was lost.');
    expire(entry, item);
    if (item.owner !== owner) throw new ServiceBusSessionError('com.microsoft:session-lock-lost', 'The session lock has expired or was lost.');
    return { entry, item };
  }
  return {
    send(queueName, resource, messages) {
      const entry = queue(queueName, resource);
      for (const message of messages) {
        assert.ok(typeof message.sessionId === 'string' && message.sessionId.length <= 128);
        session(entry, message.sessionId).messages.push({ message: message.message, sequenceNumber: ++sequence,
          enqueuedAt: now(), deliveryCount: 0 });
      }
    },
    accept(queueName, resource, sessionId, owner) {
      const entry = queue(queueName, resource);
      let item;
      if (sessionId === null || sessionId === undefined) {
        const candidates = [...entry.sessions.values()].filter(candidate => { expire(entry, candidate); return !candidate.owner && candidate.messages.length > 0; });
        item = candidates.sort((a, b) => a.messages[0].sequenceNumber - b.messages[0].sequenceNumber)[0];
        if (!item) return null;
      } else {
        item = session(entry, sessionId); expire(entry, item);
        if (item.owner && item.owner !== owner) throw new ServiceBusSessionError('com.microsoft:session-cannot-be-locked',
          `The requested session '${sessionId}' cannot be accepted. It may be locked by another receiver.`);
      }
      item.owner = owner; item.lockedUntil = now() + entry.lockMs;
      return { sessionId: item.id, lockedUntil: item.lockedUntil };
    },
    next(queueName, sessionId, owner) {
      const { item } = owned(queueName, sessionId, owner);
      const message = item.messages.shift();
      if (!message) return null;
      message.deliveryCount++;
      const lockToken = randomBytes(16);
      item.inflight.set(lockToken.toString('hex'), message);
      return { lockToken, lockedUntil: item.lockedUntil, ...message };
    },
    settle(queueName, sessionId, owner, lockToken, operation, metadata) {
      const { entry, item } = owned(queueName, sessionId, owner);
      const key = Buffer.from(lockToken).toString('hex'), message = item.inflight.get(key);
      if (!message) throw new ServiceBusSessionError('com.microsoft:message-lock-lost', 'The message lock was lost.');
      item.inflight.delete(key);
      if (operation === 'abandon') returnOrDeadLetter(entry, item, message, true);
      else if (operation === 'deadLetter') entry.deadLetter.push({ ...message, deadLetterReason: metadata?.reason,
        deadLetterDescription: metadata?.description });
      else assert.equal(operation, 'complete');
    },
    renew(queueName, sessionId, owner) {
      const { entry, item } = owned(queueName, sessionId, owner);
      item.lockedUntil = now() + entry.lockMs;
      return item.lockedUntil;
    },
    release(queueName, sessionId, owner) {
      const entry = queue(queueName), item = entry.sessions.get(sessionId);
      if (item?.owner === owner) release(entry, item);
    },
    getState(queueName, sessionId, owner) { return owned(queueName, sessionId, owner).item.state; },
    setState(queueName, sessionId, owner, state) { owned(queueName, sessionId, owner).item.state = state ?? null; },
    // Dead-letter subqueues are not session-enabled; reads use the standard peek-lock handle contract.
    receiveDeadLetter(queueName, resource) {
      const entry = queue(queueName, resource), message = entry.deadLetter.shift();
      if (!message) return null;
      message.deliveryCount++;
      const lockedUntil = now() + entry.lockMs;
      let settled = false;
      return { message, lockedUntil, deliveryCount: message.deliveryCount, sequenceNumber: message.sequenceNumber,
        deadLetterReason: message.deadLetterReason, deadLetterDescription: message.deadLetterDescription,
        async settle(operation) {
          settled = true;
          if (operation === 'abandon') entry.deadLetter.unshift(message);
          return operation === 'abandon' ? { rollbackConfirmed: true } : { commitConfirmed: true };
        },
        async close() { if (!settled) { settled = true; entry.deadLetter.unshift(message); } } };
    },
    counts(queueName) {
      const entry = queue(queueName);
      return { active: [...entry.sessions.values()].reduce((sum, item) => sum + item.messages.length + item.inflight.size, 0),
        deadLetter: entry.deadLetter.length };
    },
  };
}
