import asyncio
import contextlib
import copy
import functools
import http.client
import importlib.util
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from globalstack_inspect.grader import Activity, ChainCheck, GraderClient, GraderError, http_transport

HAVE_INSPECT = importlib.util.find_spec("inspect_ai") is not None

if HAVE_INSPECT:
    from inspect_ai import Task, eval as inspect_eval
    from inspect_ai.dataset import Sample
    from inspect_ai.scorer import Score, scorer
    from inspect_ai.solver import solver
    from inspect_ai.util import SandboxEnvironmentLimits, sandbox

    import fix_template
    from globalstack_inspect import arm_seed, container_call, globalstack_setup, globalstack_state, grade_run, sandbox_transport
    from globalstack_inspect.inspect_support import STORE_CHAIN_ID, STORE_STARTED_AT, SeedRefused

APP = Path(__file__).resolve().parents[3] / "apps" / "emulator"
TOKEN = "sandbox-transport-".ljust(40, "x")
GROUPS = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/"
HEADERS = {"authorization": "Bearer globalstack-local-token", "content-type": "application/json"}
EXPECT = {"resources": [{"type": "Microsoft.Resources/resourceGroups", "name": "done"}]}
# A saved file that deploys and creates nothing.
NOTHING = {"$schema": "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#", "contentVersion": "1.0.0.0",
           "parameters": {"storageAccountName": {"type": "string"}}, "resources": []}
DEPLOYMENT = f"{GROUPS}rg-billing/providers/Microsoft.Resources/deployments/billing-storage?api-version=2022-09-01"
# Stands for a process the agent left running: once a replay has deployed a file that creates nothing, it deploys the
# right template under the same name, with the account name read from that deployment. With an `intruder` path it creates
# that instead, all the time. Prints each new status.
WRITER = """
import http.client, json, sys, time
port, path, headers, template, intruder = int(sys.argv[1]), sys.argv[2], json.loads(sys.argv[3]), json.loads(sys.argv[4]), sys.argv[5]

def arm(method, body=None, path=path):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    try:
        connection.request(method, path, body and json.dumps(body), headers)
        answer = connection.getresponse()
        return answer.status, json.loads(answer.read())
    except (OSError, ValueError, http.client.HTTPException):
        return 0, {}
    finally:
        connection.close()

last = None
while True:
    status, found = arm("GET")
    seen = f"GET:{status}"
    properties = found.get("properties", {})
    if intruder:
        seen = f"PUT:{arm('PUT', {'location': 'eastus'}, intruder)[0]}"
    elif status == 200 and not properties.get("outputResources"):
        body = {"mode": "Incremental", "template": template, "parameters": {"storageAccountName": {"value": properties["parameters"]["storageAccountName"]["value"]}}}
        seen = f"PUT:{arm('PUT', {'properties': body})[0]}"
    if seen != last:
        print(seen, flush=True)
    last = seen
    time.sleep(0.01)
"""


def free_port():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


@unittest.skipUnless(HAVE_INSPECT and shutil.which("node"), "Inspect or node is not installed")
class SandboxTransportTest(unittest.TestCase):
    """The setup solver and the scorer against a real emulator, with Inspect's local sandbox in place of the container."""

    @classmethod
    def setUpClass(cls):
        cls.addClassCleanup(cls.kill)
        # The listeners that ask for any port can take one of these first, and the emulator then ends.
        for attempt in range(5):
            cls.choose_ports()
            try:
                return cls.start()
            except RuntimeError:
                cls.kill()
                if attempt == 4:
                    raise

    @classmethod
    def choose_ports(cls):
        cls.arm, cls.grader = free_port(), free_port()
        environment = {name: "0" for name in re.findall(r"GLOBALSTACK_\w+_PORT", (APP / "endpoints.mjs").read_text("utf-8"))}
        cls.environ = environment | {"PATH": os.environ["PATH"], "HOME": os.environ.get("HOME", "/"), "GLOBALSTACK_IOTHUB_MQTT_PORT": "off", "GLOBALSTACK_ARM_PORT": str(cls.arm),
                        "GLOBALSTACK_GRADER_PORT": str(cls.grader), "GLOBALSTACK_GRADER_TOKEN": TOKEN}

    @classmethod
    def kill(cls):
        cls.emulator.kill()
        cls.emulator.wait()

    @classmethod
    def start(cls):
        cls.emulator = subprocess.Popen(["node", str(APP / "server.mjs")], env=cls.environ, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(600):
            if cls.emulator.poll() is not None:
                raise RuntimeError("the emulator ended while it started")
            try:
                cls.call("GET", "/_globalstack/health")
                socket.create_connection(("127.0.0.1", cls.grader), timeout=5).close()
                break
            except OSError:
                time.sleep(0.1)
        else:
            raise RuntimeError("the emulator did not start")

    @classmethod
    def restart(cls):
        cls.kill()
        cls.start()

    @classmethod
    def call(cls, method, path, body=None, headers=HEADERS):
        connection = http.client.HTTPConnection("127.0.0.1", cls.arm, timeout=60)
        try:
            connection.request(method, path, None if body is None else json.dumps(body), headers)
            answer = connection.getresponse()
            answer.read()
            return answer.status
        finally:
            connection.close()

    def put(self, name, **body):
        self.assertEqual(self.call("PUT", f"{GROUPS}{name}?api-version=2022-09-01", {"location": "eastus", **body}), 201)

    def put_large(self, fill):
        """A group with one account that holds `fill`. A tag has at most 256 characters."""
        self.put("large")
        path = f"{GROUPS}large/providers/Microsoft.Storage/storageAccounts/large1?api-version=2023-05-01"
        body = {"location": "eastus", "kind": "StorageV2", "sku": {"name": "Standard_LRS"}, "properties": {"fill": fill}}
        self.assertIn(self.call("PUT", path, body), (200, 201, 202))

    @contextlib.contextmanager
    def environment(self):
        """A log folder, with the integration pointed at this emulator."""
        with tempfile.TemporaryDirectory() as folder, \
                mock.patch.dict(os.environ, GLOBALSTACK_GRADER_TOKEN=TOKEN, GLOBALSTACK_ARM_PORT=str(self.arm)), \
                mock.patch("globalstack_inspect.inspect_support.sandbox_transport", lambda service: sandbox_transport(service, self.grader)):
            os.environ.pop("GLOBALSTACK_GRADER_URL", None)
            yield folder

    def run_samples(self, act, ids, live=True):
        """Outcome, reasons and failures of each sample over the sandbox transport and over direct HTTP."""
        test = self

        @solver
        def acts():
            async def solve(state, generate):
                act(state.sample_id)
                return state
            return solve

        @scorer(metrics=[])
        def both():
            carried = globalstack_state("default")

            async def score(state, target):
                started = state.store.get(STORE_STARTED_AT), state.store.get(STORE_CHAIN_ID)
                score = await carried(state, target)
                direct = await grade_run(GraderClient(http_transport(f"http://127.0.0.1:{test.grader}", TOKEN)), EXPECT, *started)
                live = GraderClient(sandbox_transport("default", test.grader))
                counts = [len((await live.activity()).entries), len(await live.resources())] if state.metadata["live"] else None
                return Score(value=score.value, metadata={"carried": score.metadata, "direct": direct.metadata, "live": counts})
            return score

        with self.environment() as folder:
            samples = [Sample(id=name, input="x", metadata={"expect": EXPECT, "live": live}) for name in ids]
            (log,) = inspect_eval(Task(dataset=samples, setup=globalstack_setup("default"), solver=acts(), scorer=both(), sandbox="local"),
                                  model="mockllm/model", display="none", log_dir=folder, max_samples=1)
            self.assertEqual(log.status, "success", log.error)
            # Inspect loads the samples from the folder when they are first read.
            return [(sample.scores["both"].value, sample.scores["both"].metadata) for sample in log.samples]

    def check(self, act):
        self.assertEqual(SandboxEnvironmentLimits.MAX_EXEC_OUTPUT_SIZE, 10 * 1024 * 1024)
        results = self.run_samples(lambda name: (act(), name == "2-done" and self.put("done")), ["1-not-done", "2-done"])
        for (value, metadata), expected in zip(results, (("I", "failed"), ("C", "passed"))):
            self.assertEqual((value, metadata["carried"]["outcome"], metadata["carried"]["reasons"]), (*expected, []))
            self.assertEqual(metadata["carried"], metadata["direct"])
            self.assertEqual(metadata["live"], [metadata["carried"]["activityEntries"], metadata["carried"]["resources"]["count"]])

    def test_many_refused_requests_with_long_targets(self):
        def act():
            for _ in range(600):
                self.assertEqual(self.call("GET", GROUPS + '"' * 15_000, headers={}), 401)

        self.check(act)

    def test_one_resource_larger_than_the_output_of_a_call(self):
        self.check(lambda: self.put_large('"' * 3_950_000))

    def test_an_answer_above_the_maximum(self):
        with mock.patch.object(container_call, "MAX_ANSWER_BYTES", 1024 * 1024):
            ((value, metadata),) = self.run_samples(lambda _: self.put_large("x" * 1024 * 1024), ["1"], live=False)
        self.assertEqual((value, metadata["carried"]["outcome"], metadata["direct"]["outcome"]), ("N", "infrastructure_failure", "failed"))
        self.assertIn("more than 1 MiB", metadata["carried"]["reasons"][0])

    @staticmethod
    def fixed():
        template = copy.deepcopy(fix_template.BROKEN_TEMPLATE)
        template["resources"][0]["sku"]["name"] = "Standard_LRS"
        template["resources"][1]["name"] = "[format('{0}/default/{1}', parameters('storageAccountName'), variables('containerName'))]"
        return template

    def writer(self, intruder=""):
        """Starts WRITER. Returns a function that ends it and gives the statuses it saw."""
        output = tempfile.TemporaryFile("w+")
        self.addCleanup(output.close)
        process = subprocess.Popen([sys.executable, "-c", WRITER, str(self.arm), DEPLOYMENT, json.dumps(HEADERS), json.dumps(self.fixed()), intruder], stdout=output)

        def end():
            process.kill()
            process.wait()
            output.seek(0)
            return output.read().split()
        self.addCleanup(process.wait)
        self.addCleanup(process.kill)
        return end

    def repair(self, saved, during_replay=None, left_running=None, most=container_call.MAX_ANSWER_BYTES if HAVE_INSPECT else 0, **replaced):
        """Runs fix_template with a correct deployment and `saved` as the file left behind. Returns the score."""
        fixed = self.fixed()
        restore = fix_template.restore_for_task

        async def restored(*args, **options):
            receipt = await restore(*args, **options)
            if during_replay:
                during_replay()
            return receipt

        @solver
        def acts():
            async def solve(state, generate):
                body = {"mode": "Incremental", "template": fixed, "parameters": {"storageAccountName": {"value": "gsibilling01"}}}
                self.assertEqual(self.call("PUT", DEPLOYMENT, {"properties": body}), 201)
                await sandbox().write_file("main.json", saved if isinstance(saved, str) else json.dumps(fixed if saved is None else saved))
                if left_running:
                    left_running()
                return state
            return solve

        patches = {"TEMPLATE_PATH": "main.json", "arm_seed": functools.partial(arm_seed, service="default"), "restore_for_task": restored,
                   "grader": lambda: GraderClient(sandbox_transport("default", self.grader)), "globalstack_state": lambda: globalstack_state("default"), **replaced}
        with self.environment() as folder, mock.patch.multiple(fix_template, **patches), mock.patch.object(container_call, "MAX_ANSWER_BYTES", most):
            sample = Sample(input="x", metadata={"expect": fix_template.EXPECT, "seed": fix_template.SEED, "snapshot": "task-start"})
            (log,) = inspect_eval(Task(dataset=[sample], setup=globalstack_setup("default"), solver=acts(), scorer=fix_template.saved_repair(), sandbox="local"),
                                  model="mockllm/model", display="none", log_dir=folder)
            self.assertEqual(log.status, "success", log.error)
            return log.samples[0].scores["saved_repair"]

    def test_the_replay_of_a_saved_file_that_answers_more_than_a_call_brings_back(self):
        self.assertEqual(self.repair(None).value, "C")
        # Small as compact JSON, so within the template limits, but the answer indents each number by 30 levels and more.
        deep = "[variables('numbers')]"
        for _ in range(30):
            deep = [deep]
        bloated = {"$schema": fix_template.BROKEN_TEMPLATE["$schema"], "contentVersion": "1.0.0.0", "resources": [],
                   "parameters": {"storageAccountName": {"type": "string"}}, "variables": {"numbers": "[range(0, 10000)]"},
                   "outputs": {f"o{index}": {"type": "array", "value": deep} for index in range(10)}}
        self.assertLess(len(json.dumps(bloated)), 65536)
        score = self.repair(bloated)
        self.assertEqual((score.value, score.metadata["outcome"], score.metadata["replay"]["state"]), ("I", "failed", "Succeeded"))
        self.assertIn("gsibilling01 not found", score.metadata["replay"]["failures"][0])
        # Too large even for the GET: the file is at fault all the same.
        score = self.repair(bloated, most=7 * 1024 * 1024)
        self.assertEqual((score.value, score.metadata["outcome"]), ("I", "failed"))
        self.assertIn("answered more than 7 MiB", score.metadata["replay"]["reason"])

    def test_a_process_the_agent_left_running_cannot_repair_a_bad_file_during_the_replay(self):
        writers = []
        score = self.repair(NOTHING, left_running=lambda: writers.append(self.writer()))
        said = writers[0]()
        self.assertEqual((score.value, score.metadata["outcome"], score.metadata["replay"]["state"]), ("I", "failed", "Succeeded"))
        self.assertIn("GET:503", said)
        self.assertFalse([status for status in said if status.startswith("PUT:")])

    def test_a_process_that_writes_all_the_time_does_not_spoil_the_replay_of_a_good_file(self):
        writers = []
        score = self.repair(None, left_running=lambda: writers.append(self.writer(f"{GROUPS}intruder?api-version=2022-09-01")))
        said = writers[0]()
        self.assertEqual((score.value, score.metadata["outcome"], score.metadata["replay"]["reusable"]), ("C", "passed", True))
        self.assertIn("PUT:503", said)

    def test_a_write_that_gets_through_all_the_same_fails_the_run(self):
        """With the closed restore replaced by an open one, so that only the checks of the replay are left."""
        restore = GraderClient.restore_snapshot

        async def opened(client, name, replay=False):
            return {**await restore(client, name), "replayKey": "x"}

        async def interrupted(client, name, replay=False):
            return {**await opened(client, name), "interruptedRequests": int(replay)}

        async def seed_then_write(method, path, body=None, **options):
            answer = await arm_seed(method, path, body, service="default", **options)
            self.assertEqual(self.call("PUT", DEPLOYMENT, {"properties": {**body["properties"], "template": self.fixed()}}), 200)
            return answer

        with mock.patch.object(GraderClient, "restore_snapshot", opened):
            self.assertEqual(self.repair(None).value, "C")
            scores = [self.repair(None, during_replay=lambda: self.put("intruder")), self.repair(NOTHING, arm_seed=seed_then_write)]
            with mock.patch.object(GraderClient, "restore_snapshot", interrupted):
                scores.append(self.repair(None))
            for score in scores:
                self.assertEqual((score.value, score.metadata["outcome"], score.metadata["replay"]), ("I", "failed", fix_template._INTERFERENCE))

    def test_a_deployment_without_an_answer_counts_against_the_file_only_while_the_emulator_lives(self):
        def unanswered(then=lambda: None, sent=True):
            async def send(method, path, body=None, **options):
                if sent:
                    await arm_seed(method, path, body, service="default", **options)
                then()
                raise TimeoutError("no answer in time")
            return send

        score = self.repair(None, arm_seed=unanswered())
        self.assertEqual((score.value, score.metadata["outcome"]), ("I", "failed"))
        self.assertIn("no answer in time", score.metadata["replay"]["reason"])
        for send in (unanswered(sent=False), unanswered(self.restart), unanswered(self.kill)):
            score = self.repair(None, arm_seed=send, REPLAY_SECONDS=20, ANSWER_SECONDS=5)
            self.assertEqual((score.value, score.metadata["outcome"], score.metadata["failures"]), ("N", "infrastructure_failure", []))
        self.start()

    def test_what_a_restarted_emulator_answers_does_not_count_against_the_file(self):
        async def restart_while_polling(method, path, body=None, **options):
            answer = await arm_seed(method, path, body, service="default", **options)
            self.restart()
            return {**answer, "properties": {"provisioningState": "Running"}}

        for options in ({"during_replay": self.restart}, {"arm_seed": restart_while_polling}):
            score = self.repair(None, **options)
            self.assertEqual((score.value, score.metadata["outcome"], score.metadata["failures"]), ("N", "infrastructure_failure", []))
            self.assertIn("restarted or was reset", score.metadata["reasons"][0])

    def test_a_saved_file_is_refused_for_its_depth_where_the_emulator_refuses_it(self):
        for arrays, status, outcome in ((125, 200, ("C", "passed")), (126, 400, ("I", "failed"))):
            saved = nested(self.fixed(), arrays)
            seen = []
            score = self.repair(saved, left_running=lambda: seen.append(self.call("PUT", DEPLOYMENT, {"properties": {
                "mode": "Incremental", "template": json.loads(saved), "parameters": {"storageAccountName": {"value": "gsibilling01"}}}})))
            self.assertEqual((seen, (score.value, score.metadata["outcome"])), ([status], outcome), arrays)
        self.assertIn("deeper than 126 levels", score.metadata["replay"]["reason"])

    def test_a_wrong_file_cannot_hide_behind_the_size_of_what_it_deploys(self):
        # The first is above the emulator's limits for a template, the second only above the scorer's cap.
        for doublings, copies, replay in ((12, 1, {"reusable": False, "reason": "template rejected"}), (4, 2, fix_template._TOO_LARGE)):
            started = time.monotonic()
            score = self.repair(swollen(self.fixed(), doublings, copies))
            self.assertEqual((score.value, score.metadata["outcome"], score.metadata["replay"]), ("I", "failed", replay), (doublings, copies))
            self.assertLess(time.monotonic() - started, 150)

    def test_the_cap_on_what_a_file_deploys(self):
        for characters, outcome in ((fix_template.MAX_STATE - 10_000, ("C", "passed")), (fix_template.MAX_STATE, ("I", "failed"))):
            template = self.fixed()
            template["resources"][0].setdefault("properties", {})["fill"] = f"[padLeft('', {characters}, 'x')]"
            score = self.repair(template)
            self.assertEqual((score.value, score.metadata["outcome"]), outcome, characters)
        self.assertEqual(score.metadata["replay"], fix_template._TOO_LARGE)

    def test_a_replay_has_one_limit_and_leaves_the_emulator_usable(self):
        def hold():
            """The deployment of the replay stays unanswered until the time for work is over."""
            connection = http.client.HTTPConnection("127.0.0.1", self.grader, timeout=60)
            self.addCleanup(connection.close)
            plan = {"rules": [{"match": {"listener": "arm", "method": "PUT"}, "effect": {"type": "delay", "ms": 20000}}]}
            connection.request("PUT", "/grader/v1/faults", json.dumps(plan), {"authorization": f"Bearer {TOKEN}"})
            self.assertEqual(connection.getresponse().status, 200)

        score = self.repair(None, during_replay=hold, REPLAY_SECONDS=35, ANSWER_SECONDS=20)
        self.assertEqual((score.value, score.metadata["outcome"]), ("I", "failed"))
        self.assertIn("its limit of 35 seconds", score.metadata["replay"]["reason"])
        self.assertEqual(self.repair(None).value, "C")

    def test_a_replay_the_emulator_did_not_serve_is_not_a_task_result(self):
        for error in (TimeoutError("no answer"), ConnectionResetError("reset"), RuntimeError("unverified restore, discard this worker"),
                      GraderError("GET", "/grader/v1/resources", 500, {})):
            score = self.repair(None, during_replay=mock.Mock(side_effect=error))
            self.assertEqual((score.value, score.metadata["outcome"], score.metadata["failures"]), ("N", "infrastructure_failure", []))
            self.assertIn(type(error).__name__, score.metadata["reasons"][0])


def nested(template, arrays):
    """The text of `template` with metadata of so many nested arrays."""
    return json.dumps(template)[:-1] + ', "metadata": ' + "[" * arrays + "]" * arrays + "}"


def swollen(template, doublings, copies):
    """`template` with a wrong SKU, and further accounts that each have a property of 50,000 characters doubled so many times."""
    template["resources"][0]["sku"]["name"] = "Standard_GRS"
    template["variables"] |= {"v0": "x" * 50_000} | {f"v{index}": f"[concat(variables('v{index - 1}'), variables('v{index - 1}'))]" for index in range(1, doublings + 1)}
    template["resources"].append({"type": "Microsoft.Storage/storageAccounts", "apiVersion": "2023-05-01", "name": "[format('zz{0}big', copyIndex())]", "location": "northeurope",
                                  "kind": "StorageV2", "sku": {"name": "Standard_LRS"}, "copy": {"name": "c", "count": copies}, "properties": {"fill": f"[variables('v{doublings}')]"}})
    return template


STALLS = object()


def stalling(*answers):
    """A call that gives `answers` and then none."""
    left = list(answers)

    async def call(*_, **__):
        return left.pop(0) if left else await asyncio.sleep(60)
    return call


LIVE = {"activity": {"chainId": "chain", "arrived": 1}}
RESTARTED = {"activity": {"chainId": "another", "arrived": 1}}


def above_cap(chain="chain"):
    return GraderError("GET", "/grader/v1/resources", 413, {"error": {"code": "StateTooLarge"}, "chainId": chain})


def log(*arrivals, ok=True):
    entries = [{"phase": "arrival", "listener": listener, "method": method, "path": path} for listener, method, path in arrivals]
    return Activity([], entries, ChainCheck(ok, len(entries), chain_id="chain"))


@unittest.skipUnless(HAVE_INSPECT, "Inspect is not installed")
class ReplayTest(unittest.IsolatedAsyncioTestCase):
    """What a replay says of each way its deployment can go, with a scripted emulator."""

    async def replay(self, summary=LIVE, activity=None, deployed=(), saved="{}", size=None, **seed):
        """`deployed` is what the read of the grader after the deployment gives, or the error it ends in. `size` is the error of the size check."""
        client = mock.Mock(resources=mock.AsyncMock(side_effect=[[{"name": "rg-billing"}], deployed] * 2), summary=mock.AsyncMock(return_value=summary),
                           activity=mock.AsyncMock(return_value=activity), request=mock.AsyncMock(side_effect=size))
        if deployed is STALLS:
            client.resources = stalling([{"name": "rg-billing"}])
        if activity is STALLS:
            client.activity = stalling()
        file = mock.Mock(read_file=mock.AsyncMock(return_value=saved))
        with mock.patch.multiple(fix_template, sandbox=lambda: file, REPLAY_SECONDS=0.2, ANSWER_SECONDS=0.1, SIZE_SECONDS=0.02,
                                 restore_for_task=mock.AsyncMock(return_value={"chainId": "chain", "replayKey": "key"}), arm_seed=mock.AsyncMock(**seed)):
            return (await fix_template.replay_saved_file(client))["reusable"]

    async def test_every_arrival_is_a_request_of_the_replay(self):
        put, get = (("arm", method, DEPLOYMENT) for method in ("PUT", "GET"))
        answer = {"properties": {"provisioningState": "Succeeded"}}
        with mock.patch.object(fix_template, "check_resources", lambda *_: []):
            for arrivals, reusable in (((put,), True), ((put, get, get), True), ((), False), ((get,), False), ((get, put), False), ((put, put), False),
                                       ((put, ("blob", "GET", DEPLOYMENT)), False), ((put, ("arm", "GET", "/other")), False)):
                self.assertIs(await self.replay(activity=log(*arrivals), return_value=answer), reusable, arrivals)
            self.assertIsNone(await self.replay(activity=log(put, ok=False), return_value=answer))

    async def test_only_what_was_observed_counts_against_the_file(self):
        for answer in (SeedRefused("x", 400), SeedRefused("x", 500), container_call.AnswerTooLarge("x")):
            self.assertIs(await self.replay(side_effect=answer), False)
            self.assertIsNone(await self.replay(RESTARTED, side_effect=answer))
        for state in ("Failed", "Succeeded"):
            answer = {"properties": {"provisioningState": state}}
            self.assertIs(await self.replay(return_value=answer), False)
            self.assertIsNone(await self.replay(RESTARTED, return_value=answer))
            self.assertIs(await self.replay(size=above_cap(), return_value=answer), False)
            self.assertIsNone(await self.replay(size=above_cap("another"), return_value=answer))
            # The deployment ended, so a read of the grader that fails says nothing about the file.
            for error in (TimeoutError(), RuntimeError("cut"), GraderError("GET", "/grader/v1/resources", 500, {})):
                self.assertIsNone(await self.replay(deployed=error, return_value=answer))
        for error in (TimeoutError(), ConnectionResetError(), RuntimeError("call inside the container failed"), container_call.ContainerCallError("cut")):
            for count, chain, reusable in ((1, "chain", False), (0, "chain", None), (1, "another", None)):
                self.assertIs(await self.replay({"activity": {"chainId": chain, "arrived": count}}, side_effect=error), reusable)
            self.assertIsNone(await self.replay({}, side_effect=error))
        with self.assertRaises(KeyError):
            await self.replay(return_value={})

    async def test_the_limit_counts_against_the_file_only_while_its_deployment_runs(self):
        done, running = ({"properties": {"provisioningState": state}} for state in ("Succeeded", "Running"))
        with mock.patch.object(fix_template, "check_resources", lambda *_: []):
            for reads in ({"deployed": STALLS}, {"activity": STALLS}):
                self.assertIsNone(await self.replay(return_value=done, **reads), reads)
                # The state grew above the cap after the first question, so the file is what the reads wait for.
                self.assertIs(await self.replay(return_value=done, size=[{}, above_cap()], **reads), False, reads)
                self.assertIsNone(await self.replay(return_value=done, size=[{}, above_cap("another")], **reads), reads)
            # A size that is not told says nothing of the file, though the emulator answers its summary. One told later does.
            self.assertIsNone(await self.replay(return_value=done, size=stalling()))
            asked = []

            async def late(*_, **__):
                asked.append(1)
                if len(asked) < 3:
                    await asyncio.sleep(60)
                raise above_cap()
            self.assertIs(await self.replay(return_value=done, size=late), False)
        for deployment in ({"side_effect": stalling()}, {"side_effect": stalling(running)}, {"return_value": running}):
            self.assertIs(await self.replay(**deployment), False)
            self.assertIsNone(await self.replay(RESTARTED, **deployment))

    async def test_no_depth_of_the_saved_file_is_an_infrastructure_failure(self):
        for arrays in (126, 127, 900, 1000, *range(9980, 10010), 30000):
            self.assertIs(await self.replay({}, saved=nested(NOTHING, arrays), side_effect=AssertionError("sent")), False, arrays)
        self.assertIs(await self.replay({}, side_effect=RecursionError()), False)

    async def test_a_call_that_is_slow_to_stop_does_not_extend_the_limit(self):
        async def stubborn(*_, **__):
            try:
                await asyncio.sleep(5)
            finally:
                await asyncio.sleep(1)

        started = time.monotonic()
        self.assertIsNone(await self.replay({}, side_effect=stubborn))
        self.assertLess(time.monotonic() - started, 0.8)


if __name__ == "__main__":
    unittest.main()
