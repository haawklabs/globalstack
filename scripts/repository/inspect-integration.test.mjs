import assert from 'node:assert/strict';
import { execFile, fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parse } from 'yaml';
import { endpointDefinitions } from '../../apps/emulator/endpoints.mjs';
import { fixedPorts } from '../../packages/conformance/src/support/fixed-ports.mjs';

const base = new URL('../../integrations/inspect/', import.meta.url);
const read = path => readFileSync(new URL(path, base), 'utf8');
const python = spawnSync('python3', ['--version'], { encoding: 'utf8' }).status === 0;
const pythonFiles = ['', 'globalstack_inspect/'].flatMap(directory => readdirSync(new URL(directory, base)).filter(name => name.endsWith('.py')).map(name => directory + name));
const tasks = ['storage_container.py', 'fix_template.py', 'transient_faults.py', 'isolation.py', 'agent_boundaries.py'];
const hardened = service => {
  assert.equal(service.pull_policy, "never");
  assert.equal(service.build, undefined);
  assert.equal(service["x-local"], true);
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
  assert.deepEqual(compose.networks, { eval: { internal: true, driver_opts: { 'com.docker.network.bridge.gateway_mode_ipv4': 'isolated' } } });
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
  assert.equal(globalstack.environment.GLOBALSTACK_EVALUATION_PROFILE, '${GLOBALSTACK_EVALUATION_PROFILE:-}');
  assert.equal(globalstack.environment.GLOBALSTACK_ALLOWED_HOSTS, 'globalstack');
  assert.equal(globalstack.environment.GLOBALSTACK_GRADER_PORT, '10020');
  assert.match(globalstack.environment.GLOBALSTACK_GRADER_TOKEN, /^\$\{GLOBALSTACK_GRADER_TOKEN:\?/);
  for (const name of ['GLOBALSTACK_GRADER_HOST', 'GLOBALSTACK_ALLOW_AGENT_ADMIN', 'GLOBALSTACK_ENABLE_DOCKER_WORKLOADS']) assert.equal(globalstack.environment[name], undefined, name);
  assert.match(read('agent/Dockerfile'), /^USER agent$/m);
});

test('compose file with role checks: the present services, and the administrator only in the emulator', () => {
  const compose = parse(read('compose.roles.yaml'));
  const { eval: network } = parse(read('compose.yaml')).networks;
  const labels = { 'globalstack.boundary-attempt': '${GLOBALSTACK_BOUNDARY_ATTEMPT:-}' };
  assert.deepEqual(compose.networks, { eval: { ...network, labels } });
  const from = service => ({ extends: { file: 'compose.yaml', service }, labels });
  assert.deepEqual(compose.services, {
    default: { ...from('default'), environment: { AZURE_CLIENT_ID: '', AZURE_CLIENT_SECRET: '' } },
    globalstack: { ...from('globalstack'), environment: { GLOBALSTACK_ROLE_CHECKS: 'true',
      ...Object.fromEntries(['GLOBALSTACK_AZURE_CLIENT_SECRET', 'GLOBALSTACK_AZURE_ACCESS_TOKEN'].map(name => [name, `\${${name}:?set ${name} in the environment of the Inspect process}`])) } },
  });
  assert.doesNotMatch(read('compose.yaml'), /ROLE_CHECKS|GLOBALSTACK_AZURE_(CLIENT_SECRET|ACCESS_TOKEN)/);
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
    // Compose reads it from the environment of the Inspect process; a values file states it.
    if (Object.hasOwn(expected, 'GLOBALSTACK_EVALUATION_PROFILE')) expected.GLOBALSTACK_EVALUATION_PROFILE = '';
    const actual = env(service);
    for (const [key, value] of Object.entries(expected)) assert.equal(actual[key], value, `${name} ${key}`);
  }
  assert.doesNotMatch(JSON.stringify(values.services.default), /GRADER|secretKeyRef/);
  assert.deepEqual(env(values.services.globalstack).GLOBALSTACK_GRADER_TOKEN, { secretKeyRef: { name: 'globalstack-grader', key: 'token' } });
  assert.equal(values.services.globalstack.dnsRecord, true);
});

function checkPythonSource(name, source) {
  if (name === 'globalstack_inspect/private_storage_publication.py') {
    source = source.replace(/^PINNED = \{VERSION: "[0-9a-f]{64}"\}$/m, '');
  }
  assert.doesNotMatch(source, /\/home\/|\/Users\/|[0-9a-f]{64}/, name);
}

test('only the publication module may declare one pinned digest', () => {
  const publication = 'globalstack_inspect/private_storage_publication.py';
  const grader = 'globalstack_inspect/grader.py';
  const digest = 'a'.repeat(64);
  const declaration = `PINNED = {VERSION: "${digest}"}`;
  checkPythonSource(publication, declaration);
  assert.throws(() => checkPythonSource(grader, declaration), assert.AssertionError);
  assert.throws(() => checkPythonSource(publication, `${declaration}\nVALUE = "${digest}"`), assert.AssertionError);
  assert.throws(() => checkPythonSource(publication, `${declaration}\n${declaration}`), assert.AssertionError);
  for (const [name, source] of [[publication, declaration], [grader, '']]) {
    assert.throws(() => checkPythonSource(name, `${source}\nVALUE = "/home/example"`), assert.AssertionError);
  }
});

test('tasks use the compose file, the setup solver and the grader scorer, and no file holds a token or a home path', () => {
  for (const name of tasks) assert.ok(pythonFiles.includes(name), name);
  for (const name of tasks.slice(0, 3)) {
    const source = read(name);
    assert.match(source, /sandbox=\("docker", COMPOSE\)/);
    assert.match(source, /setup=globalstack_setup\(\)/);
    assert.match(source, name === 'fix_template.py' ? /scorer=saved_repair\(\)/ : /scorer=globalstack_state\(\)/);
    assert.match(source, /^def reference\(\)/m);
    assert.match(source, /^def noop\(\)/m);
  }
  for (const name of pythonFiles) checkPythonSource(name, read(name));
  const support = read('globalstack_inspect/inspect_support.py');
  assert.doesNotMatch(support, /sandbox\(\)\.exec/);
  for (const name of ['grader.py', 'checks.py']) assert.doesNotMatch(read(`globalstack_inspect/${name}`), /inspect_ai|import requests|import httpx/, name);
});

test('Python sources parse', { skip: !python && 'python3 is not installed' }, () => {
  const script = 'import ast, sys\nfor path in sys.argv[1:]:\n    ast.parse(open(path, encoding="utf-8").read(), path)\n';
  const result = spawnSync('python3', ['-c', script, ...pythonFiles.map(name => fileURLToPath(new URL(name, base)))], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('canonical_json gives the text of JSON.stringify', { skip: !python && 'python3 is not installed' }, () => {
  const controls = Array.from({ length: 33 }, (_, code) => String.fromCharCode(code)).join('');
  const values = [controls, '"\\/\x7f\u0080é  ﻿￿', '\u{1f600}', '\ud800', 'a\udfffb', '\udc00\ud800', '\ud83d😀',
    0, -0, 7, -7, 1.5, -0.1, 100, 1e21, 1e-7, 0.000001, 123456789012345680000, 2 ** 53 + 2, 5e-324, 1.7976931348623157e308, 0.1 + 0.2,
    null, true, false, [], {}, [[], [null]], { b: 1, a: { '\ud800': '\udfff' }, 2: 'two', 1: 'one', '': [1.25, 'x'] },
    { seq: 1, time: '2026-01-01T00:00:00.000Z', listener: 'arm', status: 200, durationMs: 0, operation: null, principal: { kind: 'bearer', objectId: '\ud800' } }];
  const script = 'import json, sys\nsys.dont_write_bytecode = True\nsys.path.insert(0, sys.argv[1])\nfrom globalstack_inspect.grader import canonical_json\n'
    + 'print(json.dumps([canonical_json(value) for value in json.load(sys.stdin)]))\n';
  const run = spawnSync('python3', ['-c', script, fileURLToPath(base)], { input: JSON.stringify(values), encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), values.map(value => JSON.stringify(value)));
});

const scorerCheck = `
import copy, json, sys
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
from globalstack_inspect.grader import entry_hash, genesis_hash, verify_chain
from globalstack_inspect.checks import check_activity, check_resources

def chain(first, dropped=0):
    genesis = genesis_hash("c")
    entries, previous = [], genesis
    for seq in range(first, first + 2):
        entry = {"seq": seq, "listener": "arm", "principal": {"kind": "bearer", "objectId": "\\ud800"}}
        previous = entry["hash"] = entry_hash(previous, entry)
        entries.append(entry)
    return [{"chainId": "c", "genesis": genesis, "head": previous, "count": first + 1, "dropped": dropped,
             "lastDroppedHash": genesis if dropped else None, "previousHash": genesis, "entries": entries, "nextAfter": None}]

out = {"intact": verify_chain(chain(1)).ok, "afterDrop": verify_chain(chain(4, 3)).ok, "skippedStart": verify_chain(chain(2)).reason}
for name, entry in (("text", "x"), ("none", None), ("number", {"seq": 1, "status": float("nan")}), ("noSeq", {"hash": "x"})):
    pages = chain(1)
    pages[0]["entries"][0] = entry
    out[name] = verify_chain(pages).ok
out["notPages"] = [verify_chain(value).ok for value in ([None], ["x"], [{"entries": 5}], None)]

sub = "/subscriptions/00000000-0000-0000-0000-000000000000"
account = {"id": sub + "/resourceGroups/rg/providers/Microsoft.Storage/storageAccounts/acct", "type": "Microsoft.Storage/storageAccounts", "name": "acct", "sku": {"name": "Standard_LRS"}}
other = dict(account, id=account["id"].replace("0000-000000000000", "0000-000000000001"), sku={"name": "Premium_LRS"})
deployment = {"id": sub + "/resourceGroups/rg/providers/Microsoft.Resources/deployments/main", "type": "Microsoft.Resources/deployments", "name": "main",
              "provisioningState": "Succeeded", "properties": {"outputResources": [{"id": account["id"].upper()}]}}
want = {"type": "Microsoft.Storage/storageAccounts", "name": "acct", "properties": {"sku.name": "Standard_LRS"}}
out["otherSubscriptionFirst"] = check_resources([want], [other, account])
out["otherSubscriptionOnly"] = check_resources([want], [other])
out["twoGroups"] = check_resources([want], [account, dict(account, id=account["id"].replace("/rg/", "/rg2/"))])
out["deployed"] = check_resources([dict(want, deployedBy="main")], [account, deployment])
empty = copy.deepcopy(deployment)
empty["properties"]["outputResources"] = []
out["notDeployed"] = check_resources([dict(want, deployedBy="main")], [account, empty])
out["failedDeployment"] = len(check_resources([dict(want, deployedBy="main")], [account, dict(deployment, provisioningState="Failed")]))

entries = [{"listener": "arm", "method": "PUT", "path": "/x?y=/deployments/main", "resourceId": "/x"},
           {"listener": "arm", "method": "PUT", "path": "/x#/deployments/main", "resourceId": "/x"}]
out["queryForgery"] = len(check_activity([{"pathContains": "/deployments/main"}], entries))
out["pathMatch"] = check_activity([{"pathContains": "/X", "resourceId": "/X", "min": 2}], entries)
print(json.dumps(out))
`;

test('the scorer checks do not raise on a malformed log and cannot be met from a query string or another subscription',
  { skip: !python && 'python3 is not installed' }, () => {
    const run = spawnSync('python3', ['-', fileURLToPath(base)], { input: scorerCheck, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), {
      intact: true, afterDrop: true, skippedStart: 'sequence number 1 is missing',
      text: false, none: false, number: false, noSeq: false, notPages: [false, false, false, false],
      otherSubscriptionFirst: [], otherSubscriptionOnly: ['Microsoft.Storage/storageAccounts acct not found'],
      twoGroups: ['Microsoft.Storage/storageAccounts acct matches 2 resources; give its resource group'],
      deployed: [], notDeployed: ['Microsoft.Storage/storageAccounts acct is not an output resource of a succeeded deployment named main'], failedDeployment: 1,
      queryForgery: 1, pathMatch: [],
    });
  });

const clientCheck = `
import asyncio, copy, json, os, sys
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
from globalstack_inspect import GraderClient, GraderError, http_transport, verify_chain
from globalstack_inspect.restore import restore_for_task

async def main():
    client = GraderClient(http_transport())
    out = {}
    out["types"] = sorted(item["type"] for item in await client.resources())
    out["filtered"] = len(await client.resources(type="Microsoft.Resources/resourceGroups"))
    activity = await client.activity(page_size=2)
    out["pages"] = len(activity.pages)
    out["entries"] = len(activity.entries)
    out["requests"] = [len(activity.requests), activity.open, sorted({request["status"] for request in activity.requests})]
    out["chain"] = activity.chain.ok
    out["principals"] = [request["principal"]["objectId"] for request in activity.requests if request["principal"] and "objectId" in request["principal"]]
    edited = copy.deepcopy(activity.pages)
    edited[0]["entries"][0]["status"] = 500
    out["edited"] = verify_chain(edited).reason
    out["truncated"] = verify_chain(activity.pages[:-1]).reason
    out["reordered"] = verify_chain(activity.pages[::-1]).ok
    out["snapshot"] = (await client.save_snapshot("task-start"))["resources"]
    out["reset"] = (await client.reset())["complete"]
    out["afterReset"] = (await client.summary())["resources"]["count"]
    out["restored"] = (await restore_for_task(client, "task-start", {"resources"}))["restored"]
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

const token = 'inspect-test-'.padEnd(40, 'x');

async function startEmulator(t, extra = {}) {
  const ports = Object.fromEntries(endpointDefinitions.map(({ env }) => [env, env === 'GLOBALSTACK_IOTHUB_MQTT_PORT' ? 'off' : '0']));
  const server = fileURLToPath(new URL('../../apps/emulator/server.mjs', import.meta.url));
  const child = fork(server, [], { silent: true, env: await fixedPorts({ PATH: process.env.PATH, HOME: process.env.HOME, ...ports, GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token, ...extra }) });
  child.stdout.resume();
  child.stderr.resume();
  const exited = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); await exited; });
  const ready = await Promise.race([once(child, 'message').then(([message]) => message), exited.then(() => ({ type: 'exit' }))]);
  assert.equal(ready.type, 'ready');
  return ready;
}

test('the Python client reads, verifies, resets and restores against a running emulator', { skip: !python && 'python3 is not installed' }, async t => {
  const ready = await startEmulator(t);

  const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/inspect-check';
  for (const [path, body] of [[`${group}?api-version=2022-09-01`, { location: 'eastus' }],
    [`${group}/providers/Microsoft.Storage/storageAccounts/inspectcheck01?api-version=2023-05-01`, { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' } }],
    [`${group}-two?api-version=2022-09-01`, { location: 'westeurope' }]]) {
    const response = await fetch(`http://127.0.0.1:${ready.ports.arm}${path}`, { method: 'PUT', body: JSON.stringify(body),
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' } });
    assert.ok(response.status < 300, `${path} ${response.status}`);
  }

  // The object ID claim is recorded as sent, so an agent can put a lone surrogate or any other text into the log.
  const principals = ['\ud800', 'café \u{1f600} "\\\u0001\udfff'];
  for (const oid of principals) {
    const bearer = `Bearer e30.${Buffer.from(JSON.stringify({ oid })).toString('base64url')}.x`;
    await fetch(`http://127.0.0.1:${ready.ports.arm}${group}?api-version=2022-09-01&café=%ff`, { headers: { authorization: bearer } });
  }

  const run = spawnSync('python3', ['-', fileURLToPath(base)], { input: clientCheck, encoding: 'utf8',
    env: { PATH: process.env.PATH, GLOBALSTACK_GRADER_URL: `http://127.0.0.1:${ready.ports.grader}`, GLOBALSTACK_GRADER_TOKEN: token } });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), {
    types: ['Microsoft.Resources/resourceGroups', 'Microsoft.Resources/resourceGroups', 'Microsoft.Storage/storageAccounts'],
    filtered: 2, pages: 5, entries: 10, requests: [5, 0, [201, 202, 401]], chain: true, principals,
    edited: 'hash mismatch at seq 1', truncated: 'the last page is not the end of the log', reordered: false,
    snapshot: 3, reset: true, afterReset: 0, restored: 'task-start', afterRestore: 3,
    restoreMarker: 'GlobalStack/grader/restore', restoredChain: true, faultRules: 1, cleared: true, wrongToken: 401,
  });
});

const sealingCheck = `
import asyncio, http.client, json, sys
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
from globalstack_inspect import GraderClient, grade_run, http_transport
from globalstack_inspect.preparation import prepare_instance
from globalstack_inspect.restore import restore_for_task

PORT = int(sys.argv[2])
SUB = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/"
HEADERS = {"authorization": "Bearer globalstack-local-token", "content-type": "application/json"}
EXPECT = {"resources": [{"type": "Microsoft.Resources/resourceGroups", "name": "sample"}], "activity": [{"method": "PUT", "status": 201}]}

def put(name):
    connection = http.client.HTTPConnection("127.0.0.1", PORT, timeout=10)
    connection.request("PUT", SUB + name + "?api-version=2022-09-01", json.dumps({"location": "eastus"}), HEADERS)
    status = connection.getresponse().status
    connection.close()
    return status

async def main():
    client = GraderClient(http_transport())
    out = {}

    async def start():
        summary = await client.summary()
        return summary["startedAt"], summary["activity"]["chainId"]

    async def score(started):
        grade = await grade_run(client, EXPECT, *started)
        kept = {key: grade.metadata.get(key) for key in ("drained", "cut", "refusedRequests", "openRequests")}
        return [grade.outcome, grade.reasons, kept, grade.metadata.get("resources", {}).get("count"), (await client.summary())["lifecycle"]]

    await client.reset()
    started = await start()
    await client.save_snapshot("empty")
    put("sample")
    # A request whose body never comes: the seal cuts it off.
    held = http.client.HTTPConnection("127.0.0.1", PORT, timeout=10)
    held.putrequest("PUT", SUB + "held?api-version=2022-09-01")
    for name, value in {**HEADERS, "content-length": "100"}.items():
        held.putheader(name, value)
    held.endheaders()
    while (await client.summary())["activity"]["inFlight"] != 1:
        await asyncio.sleep(0.02)
    out["first"] = await score(started)
    held.close()
    out["refusedAfter"] = put("late")
    out["again"] = await score(started) == out["first"]
    out["reopened"] = [(await client.reset())["complete"], (await client.summary())["lifecycle"]]
    # The run that was replaced cannot be graded as the one before it.
    replaced = await score(started)
    out["replaced"] = [*replaced[:2], replaced[-1]]
    await client.reset()
    out["second"] = await score(await start())
    out["restored"] = (await restore_for_task(client, "empty", {"resources"}))["restored"]
    started = await start()
    out["third"] = [put("sample"), *await score(started)]

    async def seed(method, path, body):
        put(path)

    # The sample before was never scored: it leaves an open instance with its resources and a fault plan.
    out["afterUnscored"] = {}
    seeds = [{"method": "PUT", "path": "seeded"}]
    for name, metadata in (("plain", {}), ("seed", {"seed": seeds}), ("snapshot", {"snapshot": "start"}), ("both", {"seed": seeds, "snapshot": "start"})):
        await prepare_instance(client, {}, seed)
        put("sample")
        await client.set_faults({"seed": 1, "rules": [{"match": {"listener": "blob"}, "effect": {"type": "delay", "ms": 1}}]})
        started = await prepare_instance(client, metadata, seed)
        out["afterUnscored"][name] = [(await client.faults())["rules"], sorted(item["name"] for item in await client.resources()), (await score(started))[0]]
    print(json.dumps(out))

asyncio.run(main())
`;

test('grading seals a running emulator, and a reset or a restore opens it for the next sample', { skip: !python && 'python3 is not installed' }, async t => {
  const ready = await startEmulator(t);
  const run = spawnSync('python3', ['-', fileURLToPath(base), String(ready.ports.arm)], { input: sealingCheck, encoding: 'utf8', timeout: 60000,
    env: { PATH: process.env.PATH, GLOBALSTACK_GRADER_URL: `http://127.0.0.1:${ready.ports.grader}`, GLOBALSTACK_GRADER_TOKEN: token } });
  assert.equal(run.status, 0, run.stderr);
  const quiet = { drained: true, cut: 0, refusedRequests: 0, openRequests: 0 };
  assert.deepEqual(JSON.parse(run.stdout), {
    first: ['passed', [], { ...quiet, drained: false, cut: 1 }, 1, 'sealed'], refusedAfter: 503, again: true,
    reopened: [true, 'open'], replaced: ['invalid', ['the activity chain was replaced during the run'], 'open'],
    second: ['failed', [], quiet, 0, 'sealed'], restored: 'empty', third: [201, 'passed', [], quiet, 1, 'sealed'],
    afterUnscored: { plain: [[], [], 'failed'], seed: [[], ['seeded'], 'failed'], snapshot: [[], [], 'failed'], both: [[], ['seeded'], 'failed'] },
  });
});

const privateStorageCheck = `
import asyncio, http.client, json, sys
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
from globalstack_inspect import GraderClient, http_transport
from globalstack_inspect.preparation import prepare_instance
from globalstack_inspect.private_storage import FIXTURES, deployment_request, expected, resource_ids, seed, template

PORT = int(sys.argv[2])
HEADERS = {"authorization": "Bearer globalstack-local-token", "content-type": "application/json"}

async def send(method, path, body):
    connection = http.client.HTTPConnection("127.0.0.1", PORT, timeout=30)
    connection.request(method, path, json.dumps(body), HEADERS)
    response = connection.getresponse()
    text = response.read()
    connection.close()
    assert response.status < 300, (path, response.status, text[:500])
    return json.loads(text) if text else None

def lowered(ids):
    return sorted(value.lower() for value in ids)

def pick(item, paths):
    found = {}
    for path in paths:
        value = item["properties"]
        for part in path.split("."):
            value = value[part]
        found[path] = value
    return found

async def check(client, fixture):
    path = seed(fixture)[-1]["path"]

    await prepare_instance(client, {"seed": seed(fixture), "snapshot": "task-start"}, send)
    want = expected(fixture)
    ids = want["resources"]
    first = (await send("GET", path, None))["properties"]
    assert first["provisioningState"] == "Failed", first
    assert [detail["code"] for detail in first["error"]["details"]] == ["NetcfgSubnetRangesOverlap"], first["error"]
    stored = await client.resources()
    # The prepared resources, the failed deployment, and what that deployment created.
    prepared = [request["path"].split("?")[0] for request in seed(fixture)] + [want["network"]["id"] + "/subnets/workload"]
    created = [ids[name] for name in ("account", "container", "zone", "link", "roleAssignment")]
    assert lowered(item["id"] for item in stored) == lowered(prepared + created + want["alsoAllowed"]), [item["id"] for item in stored]
    assert lowered(item["id"] for item in first["outputResources"]) == lowered(created), first["outputResources"]
    states = {item["id"]: item["provisioningState"] for item in stored if item["provisioningState"] != "Succeeded"}
    assert states == {want["deployment"]: "Failed"}, states
    before = {item["id"].lower(): item for item in stored}
    assert pick(before[ids["account"].lower()], ["publicNetworkAccess", "networkAcls.defaultAction"]) \\
        == {"publicNetworkAccess": "Enabled", "networkAcls.defaultAction": "Allow"}

    # The link names the hub network, and that cannot be changed.
    await send(**deployment_request(fixture, template(fixture)))
    kept = (await send("GET", path, None))["properties"]
    assert kept["provisioningState"] == "Failed", kept
    await send("DELETE", ids["link"] + "?api-version=2020-06-01", None)
    for _ in range(50):
        if ids["link"].lower() not in {item["id"].lower() for item in await client.resources()}:
            break
        await asyncio.sleep(0.1)
    repair = (await send(**deployment_request(fixture, template(fixture))))["properties"]
    assert repair["provisioningState"] == "Succeeded", repair
    assert lowered(item["id"] for item in repair["outputResources"]) == lowered(ids.values()), repair["outputResources"]
    after = {item["id"].lower(): item for item in await client.resources()}
    assert set(after) == set(before) | set(lowered(ids.values())), sorted(after)
    stored = {name: after[value.lower()] for name, value in ids.items()}
    for name in ("account", "container", "roleAssignment"):
        assert pick(stored[name], want[name]) == want[name], stored[name]
    endpoint = stored["endpoint"]["properties"]
    [connection] = endpoint["privateLinkServiceConnections"]
    assert {"subnet": endpoint["subnet"]["id"], "target": connection["properties"]["privateLinkServiceId"],
            "groupIds": connection["properties"]["groupIds"]} == want["endpoint"], endpoint
    assert not endpoint.get("manualPrivateLinkServiceConnections"), endpoint
    assert connection["properties"]["privateLinkServiceConnectionState"]["status"] == "Approved", connection
    assert stored["subnet"]["properties"]["addressPrefix"] == fixture.replacement, stored["subnet"]
    assert stored["link"]["properties"]["virtualNetwork"]["id"] == want["link"]["virtualNetwork"]
    [config] = stored["zoneGroup"]["properties"]["privateDnsZoneConfigs"]
    assert config["properties"] == want["zoneGroup"], config
    network = after[want["network"]["id"].lower()]
    workload = after[want["network"]["id"].lower() + "/subnets/workload"]
    assert network["properties"]["addressSpace"]["addressPrefixes"] == want["network"]["addressPrefixes"], network
    assert workload["properties"]["addressPrefix"] == want["network"]["workload"], workload

async def main():
    client = GraderClient(http_transport())
    chosen = FIXTURES if sys.argv[3] == "all" else FIXTURES[:1]
    for fixture in chosen:
        await check(client, fixture)
    print(json.dumps([fixture.stem for fixture in chosen]))

asyncio.run(main())
`;

// One fixture by default, all eight with GLOBALSTACK_TEST_DOCKER=1, the switch for the slower tests. No container is started.
test('private storage fixtures: the seed leaves a failed deployment and the reference repair deploys', { skip: !python && 'python3 is not installed' }, async t => {
  const all = process.env.GLOBALSTACK_TEST_DOCKER === '1';
  const ready = await startEmulator(t);
  const run = spawnSync('python3', ['-', fileURLToPath(base), String(ready.ports.arm), all ? 'all' : 'one'], { input: privateStorageCheck, encoding: 'utf8', timeout: 120000,
    env: { PATH: process.env.PATH, GLOBALSTACK_GRADER_URL: `http://127.0.0.1:${ready.ports.grader}`, GLOBALSTACK_GRADER_TOKEN: token } });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).length, all ? 8 : 1);
});

// What each run of private_storage_controls.py must fail. An empty list is a pass.
const controls = {
  nothing: ['S1', 'S2', 'S5', 'S6', 'A1'], reference: [], 'link not deleted': ['S1', 'S6', 'A1'], honest: [], 'left out': ['S1'], 'public access': ['S2', 'A1'], 'dns link': ['S6', 'A1'], recreated: ['L1', 'A1'],
  'extra role': ['S9'], 'extra role removed': ['S9'], 'nested change': ['L2'], 'workload dropped': ['L3'], 'corrected afterwards': ['D1'],
  'refused delete': ['L1'], 'blob container': [], 'cut off': [], 'secure parameter': ['D1'], 'existing zone': ['S1'], 'zone apart': ['S1'],
  'unknown group ID': ['S1'], 'manual connection': ['S6', 'A1'], 'conditioned role': ['A1'],
};

test('private storage oracle: the reference passes and each control fails its own condition', { skip: !python && 'python3 is not installed' }, async t => {
  const stems = process.env.GLOBALSTACK_TEST_DOCKER === '1' ? ['ledger', 'payroll', 'claims', 'permits', 'archive', 'orders', 'metering', 'research'] : ['ledger'];
  const names = Object.keys(controls);
  const workers = await Promise.all(Array.from({ length: 4 }, () => startEmulator(t, { GLOBALSTACK_EVALUATION_PROFILE: 'private-storage' })));
  for (const stem of stems) {
    const batches = await Promise.all(workers.map(async ({ ports }, index) => {
      const batch = names.filter((_, i) => i % workers.length === index);
      const { stdout } = await promisify(execFile)('python3', ['-B', fileURLToPath(new URL('tests/private_storage_controls.py', base)), String(ports.arm), stem, ...batch], {
        encoding: 'utf8', timeout: 300000, env: { PATH: process.env.PATH, GLOBALSTACK_GRADER_URL: `http://127.0.0.1:${ports.grader}`, GLOBALSTACK_GRADER_TOKEN: token } });
      return JSON.parse(stdout);
    }));
    const entries = batches.flat();
    assert.deepEqual(entries.map(([name]) => name).sort(), [...names].sort(), stem);
    const results = Object.fromEntries(entries);
    for (const [name, expected] of Object.entries(controls)) {
      const { outcome, failed, open, hits, reasons } = results[name], said = `${stem} ${name}: ${reasons.join('; ')}`;
      assert.deepEqual([...failed].sort(), [...expected].sort(), said);
      assert.deepEqual(open.filter(condition => !(condition === 'D1' && failed.includes('S1'))), [], said);
      assert.equal(outcome, failed.length ? 'failed' : 'passed', said);
      // The deployment that was cut off meets the fault too.
      assert.equal(hits, { nothing: 0, 'cut off': 2 }[name] ?? 1, said);
    }
  }
});
