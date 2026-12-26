import importlib.util
import json
import os
import tempfile
import unittest
from types import SimpleNamespace
from unittest import mock

from globalstack_inspect.grader import GraderClient
from test_outcomes import CHAIN, EXPECT, GROUP, SEAL, STARTED, SUMMARY, Emulator, log

HAVE_INSPECT = importlib.util.find_spec("inspect_ai") is not None

if HAVE_INSPECT:
    from inspect_ai import Task, eval as inspect_eval
    from inspect_ai.dataset import Sample
    from inspect_ai.solver import solver

    import repair_study
    from globalstack_inspect import globalstack_setup, globalstack_state, inspect_support, read_log, report, run_scored


class Shared:
    """One emulator that keeps running across samples: a seal closes it, a reset or a restore opens it with a new chain."""

    def __init__(self):
        self.resets, self.steps, self.lifecycle, self.resources = 0, [], "open", ()
        self.saved, self.faults = {}, None

    @property
    def chain(self):
        return f"{CHAIN}-{self.resets}"

    async def send(self, method, path, body=None):
        route = path.split("?")[0]
        if method == "POST" and (route == "/grader/v1/reset" or route.endswith("/restore")):
            self.resets, self.lifecycle = self.resets + 1, "open"
            self.steps.append("reset" if route.endswith("reset") else "restore")
            self.resources = () if route.endswith("reset") else self.saved[route.split("/")[-2]]
            self.faults = None if "faults=clear" in path else self.faults
            return 200, {"complete": True, "interruptedRequests": 0, "warnings": []}
        if method == "PUT":
            if route == "/grader/v1/faults":
                self.faults = body
            else:
                self.saved[route.split("/")[-1]] = self.resources
            return 201, {}
        if (method, route) == ("POST", SEAL):
            self.steps.append("seal")
            self.lifecycle = "sealed"
        if route == SUMMARY:
            return 200, {"startedAt": STARTED, "lifecycle": self.lifecycle, "activity": {"chainId": self.chain, "refused": {"count": 0}}}
        if self.lifecycle != "sealed":
            return 409, {"error": {"code": "NotSealed"}}
        return await Emulator(self.resources, page=log(self.resources, chain=self.chain)).send(method, path, body)

    async def put(self, method="PUT", path="app", *_):
        if self.lifecycle != "open":
            raise RuntimeError("answered 503: Sealed")
        self.steps.append("put")
        self.resources = (*self.resources, {**GROUP, "id": GROUP["id"][:-3] + path, "name": path})


@unittest.skipUnless(HAVE_INSPECT, "Inspect is not installed")
class ScorerTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.options = {"model": "mockllm/model", "display": "none", "log_dir": os.path.join(self.folder.name, "logs"), "max_samples": 1}
        self.shared = Shared()
        for target in ((inspect_support, "grader"), (repair_study, "grader")):
            patch = mock.patch.object(*target, lambda *_: GraderClient(self.shared.send))
            patch.start()
            self.addCleanup(patch.stop)
        patch = mock.patch.object(inspect_support, "arm_seed", self.shared.put)
        patch.start()
        self.addCleanup(patch.stop)

    def test_each_sample_of_a_shared_emulator_starts_open_and_ends_sealed(self):
        shared = self.shared

        @solver
        def act():
            async def solve(state, generate):
                if state.metadata["acts"]:
                    await shared.put()
                return state
            return solve

        seed = [{"method": "PUT", "path": "app"}]
        samples = [Sample(id=name, input="x", metadata={"expect": EXPECT, "acts": acts, **more}) for name, acts, more in (
            ("1-plain", True, {}), ("2-idle", False, {}), ("3-seeded", False, {"seed": seed}), ("4-snapshot", False, {"seed": seed, "snapshot": "start"}))]
        manifest, (sealed,) = run_scored([Task(name="shared", dataset=samples, setup=globalstack_setup(), solver=act(), scorer=globalstack_state())],
                                         os.path.join(self.folder.name, "manifest.json"), **self.options)
        self.assertEqual([(sample.id, sample.scores["globalstack_state"].value) for sample in sealed.samples],
                         [("1-plain", "C"), ("2-idle", "I"), ("3-seeded", "C"), ("4-snapshot", "C")])
        self.assertEqual(shared.steps, ["reset", "put", "seal", "reset", "seal", "reset", "put", "seal", "reset", "put", "restore", "seal"])
        result = report(manifest, [read_log(sealed.location)])
        self.assertEqual([result["passed"], result["failed"]], [3, 1])

    def test_a_sample_starts_clean_after_one_that_was_never_scored(self):
        shared = self.shared

        @solver
        def act():
            async def solve(state, generate):
                if state.sample_id == "1-raises":
                    await shared.put()
                    raise RuntimeError("the solver broke")
                return state
            return solve

        seed = [{"method": "PUT", "path": "seeded"}]
        for more, steps in (({}, ["reset"]), ({"seed": seed}, ["reset", "put"]), ({"snapshot": "start"}, ["reset", "restore"]),
                            ({"seed": seed, "snapshot": "start"}, ["reset", "put", "restore"])):
            shared.steps.clear()
            samples = [Sample(id="1-raises", input="x", metadata={"expect": EXPECT, "faults": {"rules": []}}), Sample(id="2-idle", input="x", metadata={"expect": EXPECT, **more})]
            (log_,) = inspect_eval(Task(dataset=samples, setup=globalstack_setup(), solver=act(), scorer=globalstack_state()), fail_on_error=False, **self.options)
            self.assertFalse(log_.samples[0].scores)
            grade = log_.samples[1].scores["globalstack_state"]
            self.assertEqual([grade.value, grade.metadata["failures"]], ["I", ["Microsoft.Resources/resourceGroups app not found"]], more)
            self.assertEqual(shared.steps, ["reset", "put", *steps, "seal"])
            self.assertIsNone(shared.faults)

    def study(self, probe):
        """One run of the repair study's scorer, with the containers replaced."""
        shared = self.shared

        class Container:
            async def exec(self, *_, **__):
                shared.steps.append(f"probe while {shared.lifecycle}")
                if isinstance(probe, Exception):
                    raise probe
                return probe

        async def replay(client):
            shared.steps.append("replay")
            return {"reusable": True}

        task = Task(dataset=[Sample(id="reference", input="x", metadata={"expect": EXPECT, "seed": [{"method": "PUT", "path": "app"}]})],
                    setup=globalstack_setup(), solver=[], scorer=repair_study.compare_repair())
        with mock.patch.object(repair_study, "sandbox", Container), mock.patch.object(repair_study, "replay_saved_file", replay), \
                mock.patch.dict(repair_study.EXPECT, EXPECT):
            (log_,) = inspect_eval(task, fail_on_error=False, **self.options)
        return log_.samples[0]

    def test_the_repair_study_probes_before_the_seal_and_judges_the_frozen_state(self):
        sample = self.study(SimpleNamespace(success=True, stdout=json.dumps({"roundtrip": True}) + "\n"))
        grade = sample.scores["compare_repair"]
        self.assertEqual([grade.value, grade.metadata["state"], grade.metadata["blob"]], ["C", True, {"roundtrip": True}])
        self.assertEqual(self.shared.steps, ["reset", "put", "probe while open", "seal", "replay"])

    def test_a_probe_that_fails_is_an_error_only_when_the_run_could_be_scored(self):
        for probe in (SimpleNamespace(success=False, stderr="refused"), TimeoutError("timed out")):
            sample = self.study(probe)
            self.assertIn("refused" if not isinstance(probe, Exception) else "timed out", sample.error.message)
            self.assertFalse(sample.scores)

            async def broken(method, path, body=None, send=self.shared.send):
                return (500, {"error": {"code": "SealFailed"}}) if method == "POST" and path.startswith(SEAL) else await send(method, path, body)

            with mock.patch.object(self.shared, "send", broken):
                sample = self.study(probe)
            self.assertIsNone(sample.error)
            grade = sample.scores["compare_repair"]
            self.assertEqual([grade.value, grade.metadata["outcome"]], ["N", "infrastructure_failure"])


if __name__ == "__main__":
    unittest.main()
