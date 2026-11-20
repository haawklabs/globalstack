import assert from 'node:assert/strict';

export function queueEvents(body) {
  const messages = [...body.matchAll(/<MessageText>([\s\S]*?)<\/MessageText>/g)].map(match => match[1]
    .replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&'));
  return messages.flatMap(message => {
    let value;
    try { value = JSON.parse(message); }
    catch { value = JSON.parse(Buffer.from(message, 'base64').toString('utf8')); }
    const events = Array.isArray(value) ? value : [value];
    assert.ok(events.every(event => typeof event?.id === 'string' && typeof event?.eventType === 'string'), 'Unexpected queue event schema');
    return events;
  });
}
