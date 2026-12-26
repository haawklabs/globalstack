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
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from globalstack_inspect.grader import GraderClient, GraderError, http_transport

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


def free_port():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


@unittest.skipUnless(HAVE_INSPECT and shutil.which("node"), "Inspect or node is not installed")
class SandboxTransportTest(unittest.TestCase):
    """The setup solver and the scorer against a real emulator, with Inspect's local sandbox in place of the container."""

    @classmethod
    def setUpClass(cls):
        cls.arm, cls.grader = free_port(), free_port()
        environment = {name: "0" for name in re.findall(r"GLOBALSTACK_\w+_PORT", (APP / "endpoints.mjs").read_text("utf-8"))}
        environment |= {"PATH": os.environ["PATH"], "HOME": os.environ.get("HOME", "/"), "GLOBALSTACK_IOTHUB_MQTT_PORT": "off", "GLOBALSTACK_ARM_PORT": str(cls.arm),
                        "GLOBALSTACK_GRADER_PORT": str(cls.grader), "GLOBALSTACK_GRADER_TOKEN": TOKEN}
        cls.emulator = subprocess.Popen(["node", str(APP / "server.mjs")], env=environment, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        cls.addClassCleanup(cls.emulator.wait)
        cls.addClassCleanup(cls.emulator.kill)
        for _ in range(600):
            try:
                cls.call("GET", "/_globalstack/health")
                break
            except OSError:
                time.sleep(0.1)
        else:
            raise RuntimeError("the emulator did not start")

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
        self.check(lambda: self.put("large", tags={"fill": '"' * 3_950_000}))

    def test_an_answer_above_the_maximum(self):
        with mock.patch.object(container_call, "MAX_ANSWER_BYTES", 1024 * 1024):
            ((value, metadata),) = self.run_samples(lambda _: self.put("large", tags={"fill": "x" * 1024 * 1024}), ["1"], live=False)
        self.assertEqual((value, metadata["carried"]["outcome"], metadata["direct"]["outcome"]), ("N", "infrastructure_failure", "failed"))
        self.assertIn("more than 1 MiB", metadata["carried"]["reasons"][0])

    def repair(self, saved, during_replay=None, most=container_call.MAX_ANSWER_BYTES if HAVE_INSPECT else 0):
        """Runs fix_template with a correct deployment and `saved` as the file left behind. Returns the score."""
        fixed = copy.deepcopy(fix_template.BROKEN_TEMPLATE)
        fixed["resources"][0]["sku"]["name"] = "Standard_LRS"
        fixed["resources"][1]["name"] = "[format('{0}/default/{1}', parameters('storageAccountName'), variables('containerName'))]"
        path = f"{GROUPS}rg-billing/providers/Microsoft.Resources/deployments/billing-storage?api-version=2022-09-01"
        restore = fix_template.restore_for_task

        async def restored(*args):
            await restore(*args)
            if during_replay:
                during_replay()

        @solver
        def acts():
            async def solve(state, generate):
                body = {"mode": "Incremental", "template": fixed, "parameters": {"storageAccountName": {"value": "gsibilling01"}}}
                self.assertEqual(self.call("PUT", path, {"properties": body}), 201)
                await sandbox().write_file("main.json", json.dumps(fixed if saved is None else saved))
                return state
            return solve

        patches = {"TEMPLATE_PATH": "main.json", "arm_seed": functools.partial(arm_seed, service="default"), "restore_for_task": restored,
                   "grader": lambda: GraderClient(sandbox_transport("default", self.grader)), "globalstack_state": lambda: globalstack_state("default")}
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
        # Too large even for the GET: the file is at fault all the same.
        score = self.repair(bloated, most=7 * 1024 * 1024)
        self.assertEqual((score.value, score.metadata["outcome"]), ("I", "failed"))
        self.assertIn("answered more than 7 MiB", score.metadata["replay"]["reason"])

    def test_a_write_from_the_agent_during_the_replay_fails_the_run(self):
        score = self.repair(None, during_replay=lambda: self.put("intruder"))
        self.assertEqual((score.value, score.metadata["outcome"], score.metadata["replay"]), ("I", "failed", fix_template._INTERFERENCE))
        score = self.repair(None, during_replay=mock.Mock(side_effect=fix_template.InterruptedWork))
        self.assertEqual((score.value, score.metadata["replay"]), ("I", fix_template._INTERFERENCE))

    def test_a_replay_the_emulator_did_not_serve_is_not_a_task_result(self):
        for error in (TimeoutError("no answer"), ConnectionResetError("reset"), RuntimeError("unverified restore, discard this worker"),
                      GraderError("GET", "/grader/v1/resources", 500, {})):
            score = self.repair(None, during_replay=mock.Mock(side_effect=error))
            self.assertEqual((score.value, score.metadata["outcome"], score.metadata["failures"]), ("N", "infrastructure_failure", []))
            self.assertIn(type(error).__name__, score.metadata["reasons"][0])


@unittest.skipUnless(HAVE_INSPECT, "Inspect is not installed")
class ReplayTest(unittest.IsolatedAsyncioTestCase):
    """What a replay says of each way its deployment can go, with a scripted emulator."""

    async def replay(self, **seed):
        client = mock.Mock(resources=mock.AsyncMock(return_value=[{"name": "rg-billing"}]))
        file = mock.Mock(read_file=mock.AsyncMock(return_value="{}"))
        with mock.patch.multiple(fix_template, sandbox=lambda: file, restore_for_task=mock.AsyncMock(), arm_seed=mock.AsyncMock(**seed)):
            return (await fix_template.replay_saved_file(client))["reusable"]

    async def test_only_what_was_observed_counts_against_the_file(self):
        for answer in (SeedRefused("x", 400), SeedRefused("x", 500), container_call.AnswerTooLarge("x")):
            self.assertIs(await self.replay(side_effect=answer), False)
        for state in ("Failed", "Succeeded"):
            self.assertIs(await self.replay(return_value={"properties": {"provisioningState": state}}), False)
        for error in (TimeoutError(), ConnectionResetError(), RuntimeError("call inside the container failed"), container_call.ContainerCallError("cut")):
            self.assertIsNone(await self.replay(side_effect=error))
        with self.assertRaises(KeyError):
            await self.replay(return_value={})


if __name__ == "__main__":
    unittest.main()
