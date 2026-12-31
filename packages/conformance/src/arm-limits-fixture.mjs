import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { endpointDefinitions } from '../../../apps/emulator/endpoints.mjs';

const token = 'grader-expr-'.padEnd(40, 'x');
const server = fileURLToPath(new URL('../../../apps/emulator/server.mjs', import.meta.url));
const randomPorts = Object.fromEntries(endpointDefinitions.map(({ env }) => [env, env === 'GLOBALSTACK_IOTHUB_MQTT_PORT' ? 'off' : '0']));
export const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/limits';
// Refusals take well under four seconds of processor time; the rest is room for a loaded machine.
export const answerWithin = 30000;

function send(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const request = http.request({ host: '127.0.0.1', port, path, method, headers, agent: false }, response => {
      let text = '';
      response.setEncoding('utf8').on('data', chunk => { text += chunk; }).on('error', reject)
        .on('end', () => resolve({ status: response.statusCode, headers: response.headers, ms: Date.now() - started, body: text ? JSON.parse(text) : null }));
    });
    request.on('error', reject);
    request.end(body);
  });
}

// A heap of the size a small evaluation container gives, in a process of its own: a missed limit ends only that process.
export async function start(t, { evaluationMode = true, settings = {} } = {}) {
  const child = fork(server, [], { silent: true, execArgv: ['--max-old-space-size=256'], env: { PATH: process.env.PATH, HOME: process.env.HOME, ...randomPorts,
    ...(evaluationMode ? { GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token } : {}), ...settings } });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
  child.stdout.resume();
  const exited = once(child, 'close');
  t.after(async () => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); await exited; });
  const ready = await Promise.race([once(child, 'message').then(([message]) => message), exited.then(() => null)]);
  assert.equal(ready?.type, 'ready', stderr);
  const arm = (method, path, body) => send(ready.ports.arm, `${path}?api-version=2022-09-01`, { method,
    headers: { authorization: `Bearer ${evaluationMode && path.startsWith('/_globalstack/') ? token : 'globalstack-local-token'}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  const grader = async path => (await send(ready.ports.grader, `/grader/v1/${path}`, { headers: { authorization: `Bearer ${token}` } })).body;
  const deploymentPath = name => `${group}/providers/Microsoft.Resources/deployments/${name}`;
  assert.equal((await arm('PUT', group, { location: 'eastus' })).status, 201);
  return { arm, grader, deploymentPath, deploy: (name, sections, action) => arm(action ? 'POST' : 'PUT', deploymentPath(name) + (action ? `/${action}` : ''),
    { properties: { mode: 'Incremental', template: template(sections) } }) };
}

export const template = sections => ({ $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources: [], ...sections });
export const networkGroup = (name, more = {}) => ({ type: 'Microsoft.Network/networkSecurityGroups', apiVersion: '2023-09-01', name, location: 'eastus', ...more });
export const nested = (name, sections, more = {}) => ({ type: 'Microsoft.Resources/deployments', apiVersion: '2022-09-01', name,
  properties: { mode: 'Incremental', expressionEvaluationOptions: { scope: 'inner' }, template: template(sections) }, ...more });
export const times = (count, make) => Object.fromEntries(Array.from({ length: count }, (_, i) => make(i)));

export const authorization = '/providers/Microsoft.Authorization/';
export const isGroup = { field: 'type', equals: 'Microsoft.Network/networkSecurityGroups' };
/** Defines a policy and assigns it to the resource group. */
export async function assign(arm, name, policyRule, { enforcementMode = 'Default', parameters } = {}) {
  const definition = `${group.split('/resourceGroups/')[0]}${authorization}policyDefinitions/${name}`;
  assert.equal((await arm('PUT', definition, { properties: { mode: 'All', policyType: 'Custom', policyRule, parameters } })).status, 201);
  assert.equal((await arm('PUT', `${group}${authorization}policyAssignments/${name}`, { location: 'eastus', identity: { type: 'SystemAssigned' },
    properties: { policyDefinitionId: definition, enforcementMode } })).status, 201);
}
export const groupPath = name => `${group}/providers/Microsoft.Network/networkSecurityGroups/${name}`;
