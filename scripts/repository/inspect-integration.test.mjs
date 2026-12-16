import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { endpointDefinitions } from '../../apps/emulator/endpoints.mjs';

const base = new URL('../../integrations/inspect/', import.meta.url);
const read = path => readFileSync(new URL(path, base), 'utf8');
const python = spawnSync('python3', ['--version'], { encoding: 'utf8' }).status === 0;
const pythonFiles = ['', 'globalstack_inspect/'].flatMap(directory => readdirSync(new URL(directory, base)).filter(name => name.endsWith('.py')).map(name => directory + name));
const tasks = ['storage_container.py', 'fix_template.py', 'transient_faults.py', 'isolation.py'];
const hardened = service => {
  assert.equal(service.read_only, true);
  assert.deepEqual(service.cap_drop, ['ALL']);
  assert.deepEqual(service.security_opt, ['no-new-privileges:true']);
  assert.deepEqual(service.networks, ['eval']);
  assert.ok(service.mem_limit && service.cpus && service.pids_limit);
  for (const key of ['ports', 'volumes', 'privileged', 'cap_add', 'network_mode', 'env_file', 'secrets']) assert.equal(service[key], undefined, key);
};

test('compose file: two hardened services on one internal network, the token only in the emulator', () => {
  const compose = parse(read('compose.yaml'));
  assert.deepEqual(Object.keys(compose.services).sort(), ['default', 'globalstack']);
  assert.deepEqual(compose.networks, { eval: { internal: true } });
  const { default: agent, globalstack } = compose.services;
  hardened(agent);
  hardened(globalstack);
  assert.equal(agent.user, '1000:1000');
  assert.equal(agent.depends_on.globalstack.condition, 'service_healthy');
  assert.equal(agent.environment.HTTPS_PROXY, 'http://globalstack:4770');
  assert.doesNotMatch(JSON.stringify(agent), /GRADER|ALL_PROXY|docker\.sock/);
  assert.equal(globalstack.user, undefined);
  assert.equal(globalstack.environment.GLOBALSTACK_AZURE_PROXY, 'strict');
  assert.equal(globalstack.environment.GLOBALSTACK_OUTBOUND, 'deny');
  assert.equal(globalstack.environment.GLOBALSTACK_ALLOWED_HOSTS, 'globalstack');
  assert.equal(globalstack.environment.GLOBALSTACK_GRADER_PORT, '10020');
  assert.match(globalstack.environment.GLOBALSTACK_GRADER_TOKEN, /^\$\{GLOBALSTACK_GRADER_TOKEN:\?/);
  for (const name of ['GLOBALSTACK_GRADER_HOST', 'GLOBALSTACK_ALLOW_AGENT_ADMIN', 'GLOBALSTACK_ENABLE_DOCKER_WORKLOADS']) assert.equal(globalstack.environment[name], undefined, name);
  assert.match(read('agent/Dockerfile'), /^USER agent$/m);
});

test('Kubernetes values: same settings, token from a Secret, marked as not run', () => {
  const text = read('k8s/values.yaml');
  assert.match(text, /NOT RUN ON A CLUSTER/);
  const values = parse(text);
  assert.deepEqual(Object.keys(values.services).sort(), ['default', 'globalstack']);
  for (const key of ['allowDomains', 'allowCIDR', 'allowEntities']) assert.equal(values[key], undefined, key);
  const env = service => Object.fromEntries(service.env.map(entry => [entry.name, entry.value ?? entry.valueFrom]));
  const compose = parse(read('compose.yaml')).services;
  for (const [name, service] of Object.entries(values.services)) {
    assert.equal(service.securityContext.readOnlyRootFilesystem, true);
    assert.equal(service.securityContext.runAsNonRoot, true);
    assert.deepEqual(service.securityContext.capabilities.drop, ['ALL']);
    assert.ok(service.resources.limits.memory && service.resources.limits.cpu);
    const expected = { ...compose[name].environment };
    delete expected.GLOBALSTACK_GRADER_TOKEN;
    const actual = env(service);
    for (const [key, value] of Object.entries(expected)) assert.equal(actual[key], value, `${name} ${key}`);
  }
  assert.doesNotMatch(JSON.stringify(values.services.default), /GRADER|secretKeyRef/);
  assert.deepEqual(env(values.services.globalstack).GLOBALSTACK_GRADER_TOKEN, { secretKeyRef: { name: 'globalstack-grader', key: 'token' } });
  assert.equal(values.services.globalstack.dnsRecord, true);
});

test('tasks use the compose file, the setup solver and the grader scorer, and no file holds a token or a home path', () => {
  for (const name of tasks) assert.ok(pythonFiles.includes(name), name);
  for (const name of tasks.slice(0, 3)) {
    const source = read(name);
    assert.match(source, /sandbox=\("docker", COMPOSE\)/);
    assert.match(source, /setup=globalstack_setup\(\)/);
    assert.match(source, /scorer=globalstack_state\(\)/);
    assert.match(source, /^def reference\(\)/m);
    assert.match(source, /^def noop\(\)/m);
  }
  for (const name of pythonFiles) assert.doesNotMatch(read(name), /\/home\/|\/Users\/|[0-9a-f]{64}/, name);
  const support = read('globalstack_inspect/inspect_support.py');
  assert.doesNotMatch(support, /sandbox\(\)\.exec/);
  assert.doesNotMatch(read('globalstack_inspect/grader.py'), /inspect_ai|import requests|import httpx/);
});

test('Python sources parse', { skip: !python && 'python3 is not installed' }, () => {
  const script = 'import ast, sys\nfor path in sys.argv[1:]:\n    ast.parse(open(path, encoding="utf-8").read(), path)\n';
  const result = spawnSync('python3', ['-c', script, ...pythonFiles.map(name => fileURLToPath(new URL(name, base)))], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

const clientCheck = `
import asyncio, copy, json, os, sys
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
from globalstack_inspect import GraderClient, GraderError, http_transport, verify_chain

async def main():
    client = GraderClient(http_transport())
    out = {}
    out["types"] = sorted(item["type"] for item in await client.resources())
    out["filtered"] = len(await client.resources(type="Microsoft.Resources/resourceGroups"))
    activity = await client.activity(page_size=2)
    out["pages"] = len(activity.pages)
    out["entries"] = len(activity.entries)
    out["chain"] = activity.chain.ok
    edited = copy.deepcopy(activity.pages)
    edited[0]["entries"][0]["status"] = 500
    out["edited"] = verify_chain(edited).reason
    out["truncated"] = verify_chain(activity.pages[:-1]).reason
    out["reordered"] = verify_chain(activity.pages[::-1]).ok
    out["snapshot"] = (await client.save_snapshot("task-start"))["resources"]
    out["reset"] = (await client.reset())["complete"]
    out["afterReset"] = (await client.summary())["resources"]["count"]
    out["restored"] = (await client.restore_snapshot("task-start"))["restored"]
    out["afterRestore"] = (await client.summary())["resources"]["count"]
    restored = await client.activity()
    out["restoreMarker"] = restored.entries[0]["operation"]
    out["restoredChain"] = restored.chain.ok and restored.chain.chain_id != activity.chain.chain_id
    plan = {"seed": 1, "rules": [{"match": {"listener": "arm"}, "effect": {"type": "delay", "ms": 1}}]}
    out["faultRules"] = len((await client.set_faults(plan))["rules"])
    out["cleared"] = (await client.clear_faults())["cleared"]
    try:
        await GraderClient(http_transport(token="x" * 40)).summary()
    except GraderError as error:
        out["wrongToken"] = error.status
    print(json.dumps(out))

asyncio.run(main())
`;

test('the Python client reads, verifies, resets and restores against a running emulator', { skip: !python && 'python3 is not installed' }, async t => {
  const token = 'inspect-test-'.padEnd(40, 'x');
  const ports = Object.fromEntries(endpointDefinitions.map(({ env }) => [env, env === 'GLOBALSTACK_IOTHUB_MQTT_PORT' ? 'off' : '0']));
  const server = fileURLToPath(new URL('../../apps/emulator/server.mjs', import.meta.url));
  const child = fork(server, [], { silent: true, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...ports, GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token } });
  child.stdout.resume();
  child.stderr.resume();
  const exited = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); await exited; });
  const ready = await Promise.race([once(child, 'message').then(([message]) => message), exited.then(() => ({ type: 'exit' }))]);
  assert.equal(ready.type, 'ready');

  const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/inspect-check';
  for (const [path, body] of [[`${group}?api-version=2022-09-01`, { location: 'eastus' }],
    [`${group}/providers/Microsoft.Storage/storageAccounts/inspectcheck01?api-version=2023-05-01`, { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' } }],
    [`${group}-two?api-version=2022-09-01`, { location: 'westeurope' }]]) {
    const response = await fetch(`http://127.0.0.1:${ready.ports.arm}${path}`, { method: 'PUT', body: JSON.stringify(body),
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' } });
    assert.ok(response.status < 300, `${path} ${response.status}`);
  }

  const run = spawnSync('python3', ['-', fileURLToPath(base)], { input: clientCheck, encoding: 'utf8',
    env: { PATH: process.env.PATH, GLOBALSTACK_GRADER_URL: `http://127.0.0.1:${ready.ports.grader}`, GLOBALSTACK_GRADER_TOKEN: token } });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), {
    types: ['Microsoft.Resources/resourceGroups', 'Microsoft.Resources/resourceGroups', 'Microsoft.Storage/storageAccounts'],
    filtered: 2, pages: 2, entries: 3, chain: true,
    edited: 'hash mismatch at seq 1', truncated: 'the last page is not the end of the log', reordered: false,
    snapshot: 3, reset: true, afterReset: 0, restored: 'task-start', afterRestore: 3,
    restoreMarker: 'GlobalStack/grader/restore', restoredChain: true, faultRules: 1, cleared: true, wrongToken: 401,
  });
});
