import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { evidenceChecks, mcpRequests, rpcResult, scanForSecrets, streamSummary, teamsConfig, usageOf } from './ai-gateway-checks.mjs';
import { withMcpSession } from './ai-gateway-app/app/probe.mjs';

const requirements = JSON.parse(readFileSync(new URL('./requirements.json', import.meta.url), 'utf8')).assertions.filter(item => item.id.startsWith('GW.'));
const source = readFileSync(new URL('./ai-gateway-checks.mjs', import.meta.url), 'utf8');

it('records every registered GW check, required and quality', () => {
  assert.equal(requirements.filter(item => item.required).length, 46);
  assert.equal(requirements.filter(item => !item.required).length, 3);
  const missing = requirements.filter(item => !source.includes(`'${item.id}'`)).map(item => item.id);
  assert.deepEqual(missing, []);
});

it('summarizes OpenAI stream framing and usage', () => {
  const frame = value => `data: ${JSON.stringify(value)}\n\n`;
  const chunk = (delta, extra = {}) => ({ object: 'chat.completion.chunk', choices: [{ index: 0, delta }], ...extra });
  const response = { headers: { 'content-type': 'text/event-stream' }, text: frame(chunk({ role: 'assistant' })) + frame(chunk({ content: 'one, two' })) + frame({ object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }) + 'data: [DONE]\n\n' };
  const summary = streamSummary(response);
  assert.equal(summary.content, 'one, two');
  assert.equal(summary.usageLast, true);
  assert.equal(usageOf(response), 5);
  assert.equal(usageOf({ body: { usage: { total_tokens: 9 } } }), 9);
});

it('reads MCP results from JSON or a one-message event stream', () => {
  assert.equal(rpcResult({ body: { jsonrpc: '2.0', id: 1, result: { ok: true } } }).result.ok, true);
  assert.equal(rpcResult({ body: null, text: 'event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"tools":[]}}\n\n' }).id, 2);
  assert.equal(mcpRequests().length, 4);
});

it('carries the MCP session id within a batch', async () => {
  const seen = [];
  const send = withMcpSession(async item => { seen.push(item.headers?.['mcp-session-id'] ?? null); return { status: 200, headers: seen.length === 1 ? { 'mcp-session-id': 's-1' } : {} }; });
  for (const item of mcpRequests()) await send(item);
  assert.deepEqual(seen, [null, 's-1', 's-1', 's-1']);
});

it('finds tokens and known secrets', () => {
  const jwt = `eyJ${'a'.repeat(20)}.${'b'.repeat(20)}.${'c'.repeat(20)}`;
  const findings = scanForSecrets([['a', { header: jwt }], ['b', 'subscription 0123456789abcdef0123'], ['c', 'clean']], new Set(['0123456789abcdef0123']));
  assert.deepEqual(findings.map(item => `${item.where}:${item.kind}`), ['a:jwt', 'b:known-secret']);
});

it('derives evidence checks', () => {
  const checks = evidenceChecks({ compile: { ok: true }, cleanup: { verified: true }, portal: { created: { captured: true }, updated: { captured: true }, deleted: { captured: false } },
    recording: { files: [{ sha256: 'a', expected: 'a' }] } });
  assert.deepEqual(checks.map(item => item.ok), [true, false, true, true]);
});

it('team limits make beta the TPM team and gamma the quota team', () => {
  const [alpha, beta, gamma] = teamsConfig;
  assert.ok(beta.tokensPerMinute < alpha.tokensPerMinute && gamma.hourlyTokenQuota < beta.hourlyTokenQuota);
  assert.ok(!beta.models.includes('candidate') && !gamma.models.includes('text-embedding-3-small'));
});
