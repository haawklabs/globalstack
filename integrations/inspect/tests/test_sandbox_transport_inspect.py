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

from globalstack_inspect.grader import GraderClient, http_transport

HAVE_INSPECT = importlib.util.find_spec("inspect_ai") is not None

if HAVE_INSPECT:
    from inspect_ai import Task, eval as inspect_eval
    from inspect_ai.dataset import Sample
    from inspect_ai.scorer import Score, scorer
    from inspect_ai.solver import solver
    from inspect_ai.util import SandboxEnvironmentLimits

    from globalstack_inspect import container_call, globalstack_setup, globalstack_state, grade_run, sandbox_transport
    from globalstack_inspect.inspect_support import STORE_CHAIN_ID, STORE_STARTED_AT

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

        with tempfile.TemporaryDirectory() as folder, \
                mock.patch.dict(os.environ, GLOBALSTACK_GRADER_TOKEN=TOKEN, GLOBALSTACK_ARM_PORT=str(self.arm)), \
                mock.patch("globalstack_inspect.inspect_support.sandbox_transport", lambda service: sandbox_transport(service, self.grader)):
            os.environ.pop("GLOBALSTACK_GRADER_URL", None)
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


if __name__ == "__main__":
    unittest.main()
