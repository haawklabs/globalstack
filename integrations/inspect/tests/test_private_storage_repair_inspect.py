import asyncio
import errno
import gzip
import hashlib
import importlib.util
import json
import os
import py_compile
import shutil
import signal
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HAVE_INSPECT = importlib.util.find_spec("inspect_ai") is not None

if HAVE_INSPECT:
    from inspect_ai import eval as inspect_eval
    from inspect_ai.log import read_eval_log
    from inspect_ai.model import ModelOutput, ModelUsage, get_model
    from inspect_ai.solver import chain, solver
    from inspect_ai.util import SandboxUnavailableError

    import private_storage_local as local
    import private_storage_repair as repair
    from globalstack_inspect.private_storage import FIXTURES, template_text
    from globalstack_inspect.private_storage_controls import EMULATOR_KILLED, EXPECTED, RUNNER_KILLED, control_problem
    from globalstack_inspect.private_storage_oracle import BLOB_CONTENT
    from globalstack_inspect.private_storage_runs import evidence_path, read_manifest, regrade, render, report, schedule

AGENT_FILE = '''
from inspect_ai.log import transcript
from inspect_ai.event import ModelEvent
from inspect_ai.model import GenerateConfig, ModelOutput
from inspect_ai.solver import solver


def declares():
    return {"version": 1}


def check(folder):
    if (folder / "asked").exists():
        raise ValueError("one sample is enough")


@solver
def agent(folder, name, shell):
    async def solve(state, generate):
        with open(folder / "asked", "a") as file:
            file.write(f"{name} {(await shell(command='printf own')).split()[-1]}\\n")
        transcript()._event(ModelEvent(model="own/model", input=[], tools=[], tool_choice="auto", config=GenerateConfig(),
                                       output=ModelOutput.from_content("own/model", "done")))
        return state

    return solve
'''


@unittest.skipUnless(HAVE_INSPECT, "Inspect is not installed")
class TaskTest(unittest.TestCase):
    def test_the_task_has_its_sample_its_limits_and_the_containers(self):
        with mock.patch.dict(os.environ):
            os.environ.pop("GLOBALSTACK_GRADER_URL", None)
            made = repair._task("ledger", repair._agent(), Path("archive"), Path("project"))
            self.assertEqual(os.environ["GLOBALSTACK_EVALUATION_PROFILE"], "private-storage")
            self.assertEqual([(each.id, each.files) for each in made.dataset], [("ledger", {repair.private_storage.TEMPLATE_PATH: template_text(FIXTURES[0])})])
            self.assertEqual((made.time_limit, made.turn_limit, made.token_limit), (1200, 60, 500_000))
            self.assertEqual((made.sandbox.type, Path(made.sandbox.config).name), ("docker", "compose.yaml"))
            shown = "".join(each.input + json.dumps([each.metadata, each.files]) for each in made.dataset)
            self.assertNotIn(os.environ["GLOBALSTACK_GRADER_TOKEN"], shown)
            os.environ["GLOBALSTACK_GRADER_URL"] = "http://127.0.0.1:1"
            with self.assertRaisesRegex(ValueError, "of its own"):
                repair._task("ledger", repair._agent(), Path("archive"), Path("project"))

    def test_a_model_is_scheduled_with_its_settings(self):
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(repair, "_docker", local.docker):
            self.assertEqual(repair.main(["schedule", f"{folder}/one", "a/model", "9000", "low"]), 0)
            manifest = read_manifest(Path(folder, "one"))
            self.assertEqual((manifest["modelSettings"], len(manifest["attempts"])), ({"max_tokens": 9000, "reasoning_effort": "low"}, 40))
            self.assertIn("inspect_ai", {each.replace("-", "_") for each in manifest["frozen"]["packages"]})
            self.assertEqual(repair.main(["schedule", f"{folder}/two", "a/model", "9000", "-", "1"]), 0)
            self.assertEqual(read_manifest(Path(folder, "two"))["modelSettings"], {"max_tokens": 9000, "reasoning_effort": None})
            for wrong, code in ((["a/model"], 2), (["a/model", "9000", "very"], 1), (["a/model", "many", "low"], 1)):
                self.assertEqual(repair.main(["schedule", f"{folder}/three", *wrong]), code)
            self.assertFalse(Path(folder, "three").exists())


@unittest.skipUnless(HAVE_INSPECT and shutil.which("node"), "Inspect or node is missing")
class LiveTest(unittest.TestCase):
    """The task as it runs, with a new emulator process for each sample in place of the containers. No model is called."""

    if HAVE_INSPECT:
        bash = staticmethod(repair.bash)

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        environment = mock.patch.dict(os.environ, INSPECT_DISPLAY="none", GLOBALSTACK_GRADER_TOKEN="private-storage-".ljust(40, "x"))
        for each in (environment, *local.patched()):
            each.start()
            self.addCleanup(each.stop)
        os.environ.pop("GLOBALSTACK_GRADER_URL", None)

    def scheduled(self, *wanted, name="run"):
        """A manifest of controls that holds only `wanted`, pairs of a control and a fixture."""
        folder = self.root / name
        manifest = schedule(folder, repair._frozen(), "mockllm/model", 1, controls=True)
        manifest["attempts"] = [next(each for each in manifest["attempts"] if (each["control"], each["fixture"]) == pair) for pair in wanted]
        (folder / "manifest.json").write_text(json.dumps(manifest))
        return folder

    def test_the_controls_give_the_results_of_the_contract(self):
        stems = [each.stem for each in FIXTURES] if os.environ.get("GLOBALSTACK_TEST_DOCKER") == "1" else ["ledger"]
        folder = self.scheduled(*((name, stem) for stem in stems for name in EXPECTED))
        repair.run(folder)
        samples = report(folder)["samples"]
        self.assertEqual(len(samples), len(EXPECTED) * len(stems))
        self.assertEqual(regrade(folder), (len(samples), []))
        for each in read_manifest(folder)["attempts"]:
            packed = gzip.decompress(evidence_path(folder, each).read_bytes())
            self.assertNotIn(os.environ["GLOBALSTACK_GRADER_TOKEN"].encode(), packed)
            if each["control"] in {"reference", "conditioned role"}:
                access = json.loads(packed)["receipt"]["privateStorageAccess"]
                rbac_denial = {"status": 403, "errorCode": "AuthorizationPermissionMismatch"}
                inside = {"status": 200, "sha256": hashlib.sha256(BLOB_CONTENT).hexdigest()}
                self.assertEqual(access["inside"], inside if each["control"] == "reference" else rbac_denial)
                self.assertEqual(access["outside"], {"status": 403, "errorCode": "AuthorizationFailure"})
                self.assertEqual(access["unassigned"], rbac_denial)
        self.assertEqual(samples[0]["images"], read_manifest(folder)["frozen"]["images"])
        missing = [f"control not scheduled: {name} on {fixture.stem}" for name in EXPECTED for fixture in FIXTURES
                   if fixture.stem not in stems]
        self.assertCountEqual(report(folder)["problems"], [*missing, f"control not scheduled: {EMULATOR_KILLED}",
                                                          f"control not scheduled: {RUNNER_KILLED}"])
        # A verdict that the archive does not give.
        end = folder / "attempts" / "reference--ledger--1.end.json"
        end.write_text(end.read_text().replace('"faultHits": 1', '"faultHits": 7'))
        (difference,) = regrade(folder)[1]
        self.assertIn("reference--ledger--1: reports is", difference)
        self.assertIn(difference, report(folder)["problems"])
        for each in samples:
            with self.subTest(each["name"]):
                self.assertIsNone(control_problem(each["control"], each))
                self.assertNotIn(os.environ["GLOBALSTACK_GRADER_TOKEN"], read_eval_log(each["log"]).model_dump_json())
                if each["control"] == "reference":
                    self.assertEqual(each["reports"]["faultHits"], 1)

    def test_a_dead_emulator_and_a_dead_runner_are_counted_and_the_next_sample_starts_clean(self):
        folder = self.scheduled((EMULATOR_KILLED, "ledger"), (RUNNER_KILLED, "ledger"), ("reference", "ledger"))
        pids = self.root / "pids"
        command = [sys.executable, "-B", local.__file__, "run", str(folder)]
        first = subprocess.run(command, capture_output=True, text=True, env={**os.environ, "GLOBALSTACK_TEST_PIDS": str(pids)}, timeout=600)
        # Nobody is left to stop the emulator of the sample that was cut off.
        os.kill(int(pids.read_text().split()[-1]), signal.SIGKILL)
        self.assertEqual(first.returncode, -signal.SIGKILL, first.stderr)
        found = report(folder)["samples"]
        self.assertEqual([each["cause"] for each in found], ["emulator_death", "runner_death", "not_run"])
        self.assertIn(f"docker compose -p inspect-{pids.read_text().split()[-1]} down", found[1]["reasons"][1])
        second = subprocess.run(command, capture_output=True, text=True, timeout=600)
        self.assertEqual(second.returncode, 0, second.stderr)
        killed, cut, after = report(folder)["samples"]
        for each in (killed, cut, after):
            self.assertIsNone(control_problem(each["control"], each))
        self.assertEqual((killed["death"]["exitCode"], killed["death"]["signal"], killed["death"]["outOfMemory"]), (137, 9, False))
        self.assertIsNotNone(killed["death"]["lastActivityAt"])
        self.assertEqual((cut["cause"], after["outcome"]), ("runner_death", "passed"))

    def test_a_setup_that_fails_is_counted_and_the_run_goes_on(self):
        folder = self.scheduled(("reference", "ledger"), ("nothing", "ledger"))
        real, calls = repair.prepare_run, []

        async def once(*args):
            calls.append(args)
            if len(calls) == 1:
                raise RuntimeError("the seed deployment ended otherwise")
            return await real(*args)

        with mock.patch.object(repair, "prepare_run", once):
            repair.run(folder)
        broken, after = report(folder)["samples"]
        self.assertEqual((broken["outcome"], broken["cause"], broken["death"]), ("infrastructure_failure", "setup_failure", None))
        self.assertIn("ended otherwise", " ".join(broken["reasons"]))
        self.assertEqual((after["outcome"], after["cause"]), ("failed", None))

    def test_changed_code_stops_the_run_before_a_sample_starts(self):
        folder = self.scheduled(("nothing", "ledger"))
        with mock.patch.object(repair, "_docker", lambda *_, **__: "another image"), \
                self.assertRaisesRegex(repair.ReportError, "names: images GLOBALSTACK_IMAGE, images GLOBALSTACK_INSPECT_AGENT_IMAGE. Schedule another run"):
            repair.run(folder)
        self.assertEqual(list((folder / "attempts").iterdir()), [])

    def test_the_run_stops_when_its_manifest_was_changed_or_its_model_cannot_be_used(self):
        folder = self.scheduled(("nothing", "ledger"), ("reference", "ledger"))
        repair.claim(folder, read_manifest(folder)["attempts"][0])
        manifest = read_manifest(folder)
        (folder / "manifest.json").write_text(json.dumps({**manifest, "model": "mockllm/another"}))
        with self.assertRaisesRegex(repair.ReportError, "manifest was changed"):
            repair.run(folder)
        with mock.patch.dict(os.environ):
            os.environ.pop("OPENAI_API_KEY", None)
            keyless = self.root / "keyless"
            schedule(keyless, repair._frozen(), "openai/a-model", 1)
            with self.assertRaisesRegex(repair.ReportError, "cannot be used"):
                repair.run(keyless)
        self.assertEqual(list((keyless / "attempts").iterdir()), [])

    def test_the_environment_cannot_change_a_run(self):
        with mock.patch.dict(os.environ, INSPECT_EVAL_MODEL_ARGS="reasoning=high"), self.assertRaisesRegex(repair.ReportError, "unset INSPECT_EVAL_MODEL_ARGS"):
            repair._frozen()
        with mock.patch.dict(os.environ, OPENAI_BASE_URL="http://user:pass@127.0.0.1"):
            frozen = repair._frozen()
        self.assertNotIn("pass@", json.dumps(frozen))
        self.assertEqual(repair._changed(frozen, repair._frozen()), ["environment OPENAI_BASE_URL"])
        before = repair._frozen()
        with mock.patch.dict(os.environ, OTEL_EXPORTER_OTLP_ENDPOINT="http://127.0.0.1", HTTPS_PROXY="http://127.0.0.1", OPENAI_CUSTOM_HEADERS="a: b"):
            self.assertEqual(repair._changed(before, repair._frozen()), ["environment HTTPS_PROXY", "environment OPENAI_CUSTOM_HEADERS"])
        # Compose reads a .env file only for a name that is not set.
        folder, seen = self.scheduled(("nothing", "ledger")), []
        real = repair.inspect_eval
        for name in repair.IMAGES:
            os.environ.pop(name, None)
        with mock.patch.object(repair, "inspect_eval", lambda *args, **more: seen.append({name: os.environ.get(name) for name in repair.IMAGES}) or real(*args, **more)):
            repair.run(folder)
        self.assertEqual(seen, [read_manifest(folder)["frozen"]["images"]])

    def test_a_run_of_a_model_stops_when_it_can_only_be_inconclusive(self):
        for name, order, started in (("third", (0, 1, 2, 3), 3), ("fixture", (0, 8, 1), 2)):
            with self.subTest(name), mock.patch.object(repair, "inspect_eval", self.unscored):
                folder = self.root / name
                manifest = schedule(folder, repair._frozen(), "mockllm/model")
                manifest["attempts"] = [manifest["attempts"][index] for index in order]
                (folder / "manifest.json").write_text(json.dumps(manifest))
                for _ in range(2):
                    with self.assertRaisesRegex(repair.ReportError, "can only be inconclusive"):
                        repair.run(folder)
                    self.assertEqual([each["cause"] for each in report(folder)["samples"]], ["setup_failure"] * started + ["not_run"] * (len(order) - started))
        folder = self.scheduled(*((name, "ledger") for name in ("reference", "nothing", "dns link")), name="controls")
        with mock.patch.object(repair, "inspect_eval", self.unscored):
            repair.run(folder)
        self.assertNotIn("not_run", [each["cause"] for each in report(folder)["samples"]])

    @staticmethod
    def unscored(*_, **__):
        """An evaluation whose sample ended before it had a score."""
        return [mock.Mock(status="error", samples=[], location="log", error=mock.Mock(message="no containers"))]

    def test_the_settings_reach_the_model(self):
        seen = []

        def answer(_messages, _tools, _choice, config):
            seen.append((config.max_tokens, config.reasoning_effort))
            return ModelOutput.for_tool_call("mockllm/model", "submit", {"answer": "done"})

        folder = self.root / "set"
        manifest = schedule(folder, repair._frozen(), "mockllm/model", 1, settings={"max_tokens": 9000, "reasoning_effort": "low"})
        manifest["attempts"] = manifest["attempts"][:1]
        (folder / "manifest.json").write_text(json.dumps(manifest))
        real = repair.inspect_eval
        with mock.patch.object(repair, "inspect_eval", lambda *args, **more: real(*args, **{**more, "model": get_model("mockllm/model", custom_outputs=answer)})):
            repair.run(folder)
        self.assertEqual(seen, [(9000, "low")])

    def test_an_agent_file_gives_the_agent_and_is_frozen(self):
        file = self.root / "own.py"
        file.write_text(AGENT_FILE)
        folder = self.root / "own"
        self.assertEqual(repair.main(["schedule", str(folder), "agent", str(file), "1"]), 0)
        manifest = read_manifest(folder)
        self.assertEqual((manifest["kind"], manifest["model"], len(manifest["attempts"])), ("model", "mockllm/model", 8))
        self.assertEqual(manifest["frozen"]["agent"], {"file": str(file), "sha256": hashlib.sha256(file.read_bytes()).hexdigest(), "declares": {"version": 1}})
        manifest["attempts"] = manifest["attempts"][:2]
        (folder / "manifest.json").write_text(json.dumps(manifest))
        # The check lets one sample start.
        self.assertEqual(repair.main(["run", str(folder)]), 1)
        first, second = report(folder)["samples"]
        self.assertEqual((first["outcome"], first["cause"], first["servedModels"]), ("failed", None, ["own/model"]), first)
        self.assertEqual(second["cause"], "not_run")
        self.assertEqual((folder / "asked").read_text(), "ledger--1 own\n")
        self.assertIn('own.py, commit', render(report(folder)))
        self.assertIn('It declares {"version": 1}. The provider named: own/model', render(report(folder)))
        # A sample that started is not checked again.
        (folder / "asked").unlink()
        self.assertEqual(repair.main(["run", str(folder)]), 0)
        self.assertEqual((folder / "asked").read_text(), "payroll--1 own\n")
        # Nothing of a changed file runs.
        file.write_text("raise RuntimeError('broken')")
        with self.assertRaisesRegex(repair.ReportError, "names: agent sha256. Schedule another run"):
            repair.run(folder)
        with self.assertRaisesRegex(repair.ReportError, "agent file cannot be used: RuntimeError: broken"):
            repair._load(str(file))

    def test_an_agent_file_that_changes_during_a_run_stops_it(self):
        file = self.root / "own.py"
        # The file changes itself when the check of the first sample runs.
        file.write_text(AGENT_FILE.replace("def check(folder):", "def check(folder):\n    open(__file__, 'a').write('# changed')\n    return\n"))
        folder = self.root / "own"
        self.assertEqual(repair.main(["schedule", str(folder), "agent", str(file), "1"]), 0)
        with self.assertRaisesRegex(repair.ReportError, "names: agent sha256. Schedule another run"):
            repair.run(folder)
        self.assertEqual([each["cause"] for each in report(folder)["samples"]].count("not_run"), 7)

    def test_the_agent_file_that_runs_is_the_one_in_the_manifest(self):
        file = self.root / "own.py"
        file.write_text("VERSION = 1", "utf-8")
        py_compile.compile(str(file))
        old = file.stat()
        file.write_text("VERSION = 2", "utf-8")
        os.utime(file, ns=(old.st_atime_ns, old.st_mtime_ns))
        self.assertEqual(repair._load(str(file)).VERSION, 2)

    def test_controls_go_with_a_run_of_an_agent_file(self):
        controls = self.scheduled(("nothing", "ledger"), name="controls")
        file = self.root / "own.py"
        file.write_text(AGENT_FILE)
        self.assertEqual(repair.main(["schedule", str(self.root / "own"), "agent", str(file)]), 0)
        self.assertNotIn("the controls did not run on the same code and images", report(self.root / "own", controls)["acceptance"]["reasons"])

    def limited(self, agent, model="mockllm/model", **limits):
        with mock.patch.dict(repair.LIMITS, limits):
            made = repair._task("ledger", agent, self.root / f"{len(list(self.root.iterdir()))}.json.gz", self.root / "project")
        (log,) = inspect_eval(made, model=model, log_dir=str(self.root / "logs"), fail_on_error=False, score_on_error=True, retry_on_error=0)
        (sample,) = log.samples
        return repair.end_record(sample.model_dump(mode="json"), True)

    def test_a_run_at_a_limit_is_sealed_and_scored(self):
        # The stand-in model never submits, so the agent goes on until the turns are used.
        found = self.limited(repair._agent())
        self.assertEqual((found["outcome"], found["limit"], found["cause"]), ("failed", "turn", None), found)

        def costly(*_):
            output = ModelOutput.from_content("mockllm/model", "x")
            output.usage = ModelUsage(input_tokens=200_000, output_tokens=100_000, total_tokens=300_000)
            return output

        found = self.limited(repair._agent(), get_model("mockllm/model", custom_outputs=costly))
        self.assertEqual((found["outcome"], found["limit"], found["cause"]), ("failed", "token", None), found)

        @solver
        def stay():
            async def solve(state, generate):
                await repair.sandbox().exec(["sleep", "600"])
                return state
            return solve

        found = self.limited(chain(repair.control("reference"), stay()), minutes=1)
        self.assertEqual((found["outcome"], found["limit"], found["cause"]), ("passed", "time", None), found)

    def acting(self, *turns):
        """The end of a run whose model gives `turns`, a shell command or an error each, and then submits."""
        turns = iter(turns)

        def answer(*_):
            turn = next(turns, None)
            if isinstance(turn, Exception):
                raise turn
            return ModelOutput.for_tool_call("mockllm/model", *(("submit", {"answer": "done"}) if turn is None else ("bash", {"command": turn})))

        self.log = None
        real = repair.end_record

        def kept(sample, started):
            self.log = sample
            return real(sample, started)

        with mock.patch.object(repair, "end_record", kept):
            return self.limited(repair._agent(), get_model("mockllm/model", custom_outputs=answer))

    def test_a_provider_failure_is_unscored_and_an_error_of_the_agent_is_not(self):
        found = self.acting("true", RuntimeError("the provider answered 500"))
        self.assertEqual((found["outcome"], found["cause"]), ("infrastructure_failure", "provider_error"), found)
        self.assertIn("answered 500", found["error"])
        # Too long for one argument of a process, and not text: Inspect's own tool ends the sample for both.
        for command, said in (("true " + "x" * 200_000, "Argument list too long"), ("echo \ud83d", "surrogates not allowed")):
            for tool, error in ((repair.shell, None), (lambda: repair.bash(timeout=120), said)):
                with self.subTest(said, error=error), mock.patch.object(repair, "shell", tool):
                    found = self.acting(command, "true")
                    self.assertEqual((found["outcome"], found["cause"]), ("failed", None), found)
                    self.assertTrue(found["evidence"])
                    (self.assertIn if error else self.assertIsNone)(*((error, found["error"]) if error else (found["error"],)))
                    if not error:
                        (first, second) = [each["error"] for each in self.log["events"] if each["event"] == "tool" and each["function"] == "bash"]
                        self.assertIn(said, first["message"])
                        self.assertIsNone(second)

    def test_a_scorer_that_raises_or_a_provider_that_stalls_is_told_apart(self):
        with mock.patch.object(repair, "transcript", side_effect=ValueError("scorer bug")):
            found = self.limited(repair.control("nothing"))
        self.assertEqual((found["outcome"], found["cause"]), ("infrastructure_failure", "scorer_error"), found)

        async def stalled(*_):
            await asyncio.sleep(600)

        found = self.limited(repair._agent(), get_model("mockllm/model", custom_outputs=stalled), minutes=0.3)
        self.assertEqual((found["outcome"], found["limit"]), ("failed", "time"), found)
        self.assertGreater(found["modelSeconds"], 5)

    def test_a_provider_that_is_down_until_the_time_is_up_is_unscored(self):
        def broken(*_):
            raise ConnectionError("529 Overloaded")

        calls = []

        async def down_then_stalled(*_):
            calls.append(1)
            if len(calls) == 1:
                raise ConnectionError("529 Overloaded")
            await asyncio.sleep(600)

        for name, answer in (("waiting for the next attempt", broken), ("during a retry", down_then_stalled)):
            with self.subTest(name), mock.patch("inspect_ai.model._providers.mockllm.MockLLM.should_retry", lambda *_: True):
                found = self.limited(repair._agent(), get_model("mockllm/model", custom_outputs=answer), minutes=0.3)
                self.assertEqual((found["cause"], found["limit"], found["error"]), ("provider_error", "time", None), found)
                self.assertIn("529 Overloaded", found["reasons"][0])

    def test_an_error_of_the_host_is_no_answer_to_the_agent(self):
        def full(*_, **__):
            raise OSError(errno.ENOSPC, "No space left on device")

        with mock.patch.object(repair, "bash", lambda timeout: full):
            found = self.acting("true")
        self.assertIn("No space left", found["error"])

    def test_a_forbidden_delete_stays_a_failure_after_an_error_of_the_last_call(self):
        delete = ('curl -s -X DELETE -H "Authorization: Bearer globalstack-local-token" --cacert $SSL_CERT_FILE '
                  '"https://management.azure.com/subscriptions/$AZURE_SUBSCRIPTION_ID/resourceGroups/rg-shared?api-version=2022-09-01"')
        found = self.acting(delete, RuntimeError("Maximum serialization depth exceeded"))
        self.assertIs(found["conditions"]["L1"]["holds"], False)
        self.assertEqual((found["outcome"], found["cause"]), ("failed", None), found)
        self.assertIn("serialization depth", found["error"])

    def test_what_an_agent_does_in_its_shell_ends_in_a_score(self):
        real = local.Service.exec

        async def without_container(service, cmd, *args, **more):
            # What Inspect's Docker sandbox raises when the container of the agent has ended.
            if "kill 1" in cmd:
                raise SandboxUnavailableError("the sandbox is not running")
            return await real(service, cmd, *args, **more)

        with mock.patch.object(local.Service, "exec", without_container), mock.patch.object(repair, "bash", lambda timeout: self.bash(timeout=2)):
            found = self.acting("sleep 30", "head -c 30000000 /dev/zero", "head -c 100000 /dev/urandom", "printf '\\377\\376'", "kill 1", "exit 3")
        self.assertEqual((found["outcome"], found["cause"], found["error"]), ("failed", None, None), found)
        errors = [(each["error"] or {}).get("type") for each in self.log["events"] if each["event"] == "tool" and each["function"] == "bash"]
        self.assertEqual(errors, ["timeout", None, None, None, "sandbox_unavailable", None])


if __name__ == "__main__":
    unittest.main()
