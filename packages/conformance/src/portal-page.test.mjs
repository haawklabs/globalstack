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

test('access denials count as errors separately from other client responses', () => {
  const context = vm.createContext({ document: stub, window: stub, EventSource: stub, fetch: stub, setInterval: () => 0, setTimeout: () => 0 });
  vm.runInContext(inlineScript(), context);
  const statuses = [0, 200, 401, 403, 404, 429, 500];
  assert.deepEqual(statuses.filter(context.failed), [0, 401, 403, 500]);
  assert.deepEqual(statuses.filter(context.otherClient), [404, 429]);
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
