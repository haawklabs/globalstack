import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { portalPage } from '../../azure-data-plane/src/portal-page.mjs';

// A stand-in for every browser API: any property, call or construction returns the stub itself.
const inlineScript = () => {
  const start = portalPage.indexOf('<script>'), end = portalPage.lastIndexOf('</script>');
  return start >= 0 && end > start ? portalPage.slice(start + '<script>'.length, end) : undefined;
};
const stub = new Proxy(function () {}, {
  get: (_, key) => key === Symbol.toPrimitive ? () => '' : key === Symbol.iterator ? function* () {} : stub,
  set: () => true, apply: () => stub, construct: () => stub,
});

test('the portal script declares its handlers at the top level and runs without a DOM error', () => {
  const script = inlineScript();
  assert.ok(script, 'the page has an inline script');
  const context = vm.createContext({ document: stub, window: stub, EventSource: stub, fetch: stub, navigator: stub, location: stub,
    setInterval: () => 0, setTimeout: () => 0, clearTimeout: () => {}, requestAnimationFrame: () => 0, console });
  vm.runInContext(script, context);
  for (const name of ['openResource', 'kindOf', 'renderFeed', 'renderMap']) assert.equal(typeof context[name], 'function', `${name} is a top-level function`);
});

test('the portal labels common resource types by service', () => {
  const script = inlineScript();
  const context = vm.createContext({ document: stub, window: stub, EventSource: stub, fetch: stub, setInterval: () => 0, setTimeout: () => 0 });
  vm.runInContext(script, context);
  const label = (type, kind) => context.kindOf({ type, kind })[0];
  assert.equal(label('Microsoft.Network/virtualNetworks'), 'VNet');
  assert.equal(label('Microsoft.Network/virtualNetworks/subnets'), 'Subnet');
  assert.equal(label('Microsoft.Network/privateEndpoints'), 'Private endpoint');
  assert.equal(label('Microsoft.CognitiveServices/accounts', 'TextAnalytics'), 'Language');
  assert.equal(label('Microsoft.CognitiveServices/accounts', 'ContentSafety'), 'Content Safety');
  assert.equal(label('Microsoft.CognitiveServices/accounts', 'OpenAI'), 'OpenAI');
  assert.equal(label('Microsoft.Cache/redisEnterprise'), 'Redis');
});

test('only service denials count as refused, separate from failures and other client responses', () => {
  const context = vm.createContext({ document: stub, window: stub, EventSource: stub, fetch: stub, setInterval: () => 0, setTimeout: () => 0 });
  vm.runInContext(inlineScript(), context);
  const statuses = [0, 200, 401, 403, 404, 429, 500];
  assert.deepEqual(statuses.filter(context.failed), [0, 500]);
  const calls = statuses.map(status => ({ from: 'worker', to: 'search', status }));
  assert.deepEqual(calls.filter(context.refused).map(h => h.status), [401, 403]);
  assert.deepEqual(calls.filter(context.otherClient).map(h => h.status), [404, 429]);
  assert.ok(context.otherClient({ from: 'client', to: 'scanner', status: 403 }));
});

test('flow map names fit the node and retain distinguishing suffixes', () => {
  const context = vm.createContext({ document: stub, window: stub, EventSource: stub, fetch: stub, setInterval: () => 0, setTimeout: () => 0 });
  vm.runInContext(inlineScript(), context);
  const text = { textContent: 'document-scenario-long-scanner', getComputedTextLength() { return this.textContent.length * 8; } };
  context.fitNodeLabel(text, 120);
  assert.equal(text.textContent, 'documen…scanner');
  text.textContent = 'worker';
  context.fitNodeLabel(text, 120);
  assert.equal(text.textContent, 'worker');
});

test('document processing map separates labels at 1280px and highlights refused service calls', () => {
  const elements = [];
  const map = {
    clientWidth: 1280 - 40 - 360 - 16 - 2, // Main padding, sidebar, gap and panel borders.
    style: {}, replaceChildren() {}, setAttribute() {}, querySelectorAll: () => [],
    append: item => elements.push(item), insertBefore() {},
  };
  const counters = {};
  const document = {
    getElementById: id => id === 'map' ? map : counters[id] ??= {},
    addEventListener() {}, querySelectorAll: () => [],
    createElementNS: (_, tag) => ({
      tag, style: {}, append() {}, setAttribute(key, value) { this[key] = value; },
      getBBox() {
        const width = this.textContent.length * 6;
        return { x: this.x - (this['text-anchor'] === 'end' ? width : width / 2), y: this.y - 10, width, height: 12 };
      },
    }),
  };
  const context = vm.createContext({ document, window: stub, EventSource: stub, setInterval: stub, requestAnimationFrame: stub });
  vm.runInContext(inlineScript(), context);
  context.renderGroups = context.renderFeed = stub;
  const resources = ['worker', 'scanner', 'processor', 'search', 'storage', 'vault', 'queue'].map((name, i) => ({
    name, id: name, hosts: [name], type: i === 0 ? 'Microsoft.Web/sites' : i < 3 ? 'Microsoft.App/containerApps' : 'Microsoft.Storage/storageAccounts',
  }));
  const hops = [
    ['worker', 'search', 403], ['worker', 'storage', 404], ['worker', 'vault', 200],
    ['worker', 'queue', 200], ['scanner', 'storage', 200], ['worker', 'scanner', 200],
  ].map(([from, to, status], i) => ({ from, to, status, at: new Date().toISOString(), seq: i + 1, ms: 12 }));
  context.applySnapshot({ groups: [{ resources }], hops });
  context.render();
  assert.equal(counters.sRefused.textContent, 1);
  assert.equal(counters.sErr.textContent, 0);
  assert.equal(counters.sClient.textContent, 1);
  const paths = elements.filter(item => item.tag === 'path');
  const [start, , control1, , control2, , end] = paths.at(-1).d.replace(/[MC]/g, '').split(' ').map(Number);
  assert.ok(start === end && control1 > start && control2 > end);
  assert.match(paths[0].class, /err/);
  assert.doesNotMatch(paths[1].class, /err/);
  const labels = elements.filter(item => item.tag === 'text');
  assert.equal(labels[0].textContent, '1 call · 12 ms · 1 refused (403)');
  assert.equal(labels[1].textContent, '1 call · 12 ms');
  const boxes = labels.map(label => {
    const box = label.getBBox();
    const [dx, dy] = label.transform.slice('translate('.length, -1).split(' ').map(Number);
    return { ...box, x: box.x + dx, y: box.y + dy };
  });
  assert.equal(boxes.length, hops.length);
  for (const [i, a] of boxes.entries()) {
    assert.ok(a.x >= 0 && a.x + a.width <= map.clientWidth && a.y >= 26 && a.y + a.height <= parseFloat(map.style.height));
    for (const b of boxes.slice(0, i)) {
      assert.ok(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y);
    }
  }
});

test('the Security tab reads the findings when it opens and lists each with its rule, resource, property and fix', async () => {
  class Node { constructor() { this.children = []; } append(...items) { this.children.push(...items); } replaceChildren() { this.children = []; } setAttribute() {} }
  const feed = new Node(), button = { dataset: { tab: 'security' }, classList: stub };
  const document = { createElement: () => new Node(), getElementById: id => (id === 'feed' ? feed : stub), addEventListener() {}, querySelectorAll: () => [button] };
  let answer = null;
  const fetch = async path => (path === '/api/check' && answer ? { ok: true, json: async () => answer } : { ok: false });
  const context = vm.createContext({ document, Node, window: stub, EventSource: stub, fetch, setInterval: () => 0, requestAnimationFrame: () => 0 });
  vm.runInContext(inlineScript(), context);
  const text = node => (node.textContent ?? '') + node.children.map(text).join('|');
  const show = async report => { answer = report; button.onclick(); await new Promise(setImmediate); context.renderFeed(); return text(feed); };
  const finding = { severity: 'high', ruleId: 'some.rule', resourceId: '/subscriptions/s/vaults/kv', property: 'properties.open' }, fixes = { 'some.rule': 'Close it.' };
  assert.match(await show(null), /are not loaded/);
  assert.match(await show({ count: 0, findings: [], fixes: {} }), /No security findings\./);
  assert.match(await show({ count: 1, findings: [finding], fixes }), /high\|some\.rule\|kv\|properties\.open\|Close it\./);
  assert.doesNotMatch(text(feed), /Showing/);
  assert.match(await show({ count: 301, findings: [finding], fixes }), /Showing 1 of 301 findings\./);
});
