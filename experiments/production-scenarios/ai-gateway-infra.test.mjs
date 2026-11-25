import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { teamsConfig } from './ai-gateway-checks.mjs';

// Static checks on the compiled template: rendered policies are well-formed XML and carry the registered
// AI gateway policies. Compilation itself is checked by GW.lifecycle.compile with the pinned runner.
const main = JSON.parse(readFileSync(new URL('./ai-gateway-infra/compiled/main.json', import.meta.url), 'utf8'));
const params = main.parameters;

function wellFormed(xml) {
  const stack = [];
  for (const match of xml.matchAll(/<(\/?)([A-Za-z][\w.-]*)((?:\s+[\w:-]+="[^"<]*")*)\s*(\/?)>|<|>/g)) {
    if (match[0] === '<') throw new Error(`stray < near ${xml.slice(match.index - 40, match.index + 40)}`);
    if (match[0] === '>') continue;
    const [, closing, name, , selfClosing] = match;
    if (closing) { const open = stack.pop(); if (open !== name) throw new Error(`</${name}> closes <${open}>`); }
    else if (!selfClosing) stack.push(name);
  }
  if (stack.length) throw new Error(`unclosed ${stack.join(',')}`);
  return true;
}
const routeWhens = Object.entries(main.variables.modelRoutes).map(([model, backend]) =>
  `<when condition="@(context.Variables.GetValueOrDefault&lt;string&gt;(&quot;model&quot;, &quot;&quot;) == &quot;${model}&quot;)"><set-variable name="backendId" value="${backend}" /></when>`).join('');
const apiPolicy = main.variables.apiPolicyTemplate.replace('{routes}', routeWhens).replaceAll('{safety}', '2').replace('{retries}', '2');
const productPolicy = team => main.variables.productPolicyTemplate.replaceAll('{tenant}', 't').replaceAll('{audience}', 'a').replace('{principal}', 'p')
  .replace('{models}', team.models.map(model => `&quot;${model}&quot;`).join(', ')).replace('{tpm}', team.tokensPerMinute).replace('{quota}', team.hourlyTokenQuota);

it('renders well-formed API and product policies', () => {
  assert.ok(wellFormed(apiPolicy));
  for (const team of teamsConfig) assert.ok(wellFormed(productPolicy(team)));
  assert.throws(() => wellFormed('<a b="x<y" />'));
  assert.throws(() => wellFormed('<a><b></a>'));
});

it('carries the registered AI gateway policies', () => {
  for (const needle of ['<authentication-managed-identity resource="https://cognitiveservices.azure.com" />', '<llm-content-safety backend-id="content-safety" shield-prompt="true">',
    '<llm-emit-token-metric namespace="ai-gateway">', '<dimension name="Team"', '<dimension name="Model"', 'name="api-key" exists-action="delete"', '<retry condition=']) assert.ok(apiPolicy.includes(needle), needle);
  const product = productPolicy(teamsConfig[0]);
  for (const needle of ['token-quota-period="Hourly"', 'remaining-tokens-header-name="x-gw-remaining-tokens"', 'retry-after-header-name="Retry-After"', '<required-claims><claim name="oid"', 'model_not_allowed'])
    assert.ok(product.includes(needle), needle);
  assert.match(main.variables.cachePolicy, /<vary-by>@\(context\.Product\?\.Id/);
  assert.match(JSON.stringify(main.variables.operations), /llm-semantic-cache-store/);
  assert.match(JSON.stringify(main.variables.operations), /StatusCode == 200/);
});

it('keeps the registered defaults', () => {
  assert.equal(params.apimSku.defaultValue, 'StandardV2');
  assert.equal(params.spilloverDeployment.defaultValue, 'chat-spill');
  assert.equal(params.openaiAccountName.defaultValue, 'gsscenarioopenai');
  assert.equal(params.privateNetworking.defaultValue, false);
  const json = JSON.stringify(main);
  for (const needle of ['"acceptRetryAfter":true', 'RediSearch', 'EnterpriseCluster', 'GatewayLlmLogs', '"type":"mcp"', 'largeLanguageModel']) assert.ok(json.includes(needle), needle);
  assert.ok(!/Microsoft\.CognitiveServices\/accounts\/deployments/.test(json.replace(/"existing":true/g, '')), 'main never writes model deployments');
});
