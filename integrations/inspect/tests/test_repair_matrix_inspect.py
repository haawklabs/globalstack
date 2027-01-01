"""Every generated repair problem against a real emulator on loopback: its reference, its shortcut and the wrong role. No model is called."""

import asyncio
import functools
import http.client
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HAVE_INSPECT = importlib.util.find_spec("inspect_ai") is not None

if HAVE_INSPECT:
    import private_storage_local as local
    from globalstack_inspect import SUBSCRIPTION_ID, GraderClient, grade_run
    from globalstack_inspect.local_grader import local_transport
    from globalstack_inspect.private_storage import TEMPLATE_PATH
    from globalstack_inspect.private_storage_controls import CONDITIONS, SHORTCUT_FAILS, WRONG_ROLE_FAILS, control_script
    from globalstack_inspect.private_storage_oracle import judge
    from globalstack_inspect.private_storage_setup import prepare_run
    from globalstack_inspect.repair_variants import repair_task

TOKEN = "repair-matrix-".ljust(40, "x")


@unittest.skipUnless(HAVE_INSPECT and shutil.which("node"), "Inspect or node is missing")
class MatrixTest(unittest.TestCase):
    """One emulator for the class. Each episode resets it, so every script starts from a clean state."""

    @classmethod
    def setUpClass(cls):
        folder = tempfile.TemporaryDirectory()
        cls.addClassCleanup(folder.cleanup)
        cls.folder = Path(folder.name)
        with mock.patch.dict(os.environ, GLOBALSTACK_GRADER_TOKEN=TOKEN, GLOBALSTACK_EVALUATION_PROFILE="private-storage"):
            process = local.start_emulator(folder.name)
        local.EMULATORS.pop(str(process.pid))
        cls.addClassCleanup(process.wait)
        cls.addClassCleanup(process.kill)
        cls.arm, cls.grader = local.PORTS["arm"], local.PORTS["grader"]

    async def send(self, method, path, body):
        def call():
            connection = http.client.HTTPConnection("127.0.0.1", self.arm, timeout=60)
            try:
                connection.request(method, path, None if body is None else json.dumps(body),
                                   {"authorization": "Bearer globalstack-local-token", "content-type": "application/json"})
                answer = connection.getresponse()
                return answer.status, answer.read()
            finally:
                connection.close()

        status, text = await asyncio.to_thread(call)
        if status >= 300:
            raise RuntimeError(f"seed {method} {path} answered {status}: {text[:300]}")
        return json.loads(text) if text else None

    async def episode(self, exercise, name):
        """Runs one script as the agent and gives the script's process and the grade."""
        client = GraderClient(local_transport(self.grader, TOKEN))
        baseline = await prepare_run(client, exercise.fixture, self.send)
        template = self.folder / "main.json"
        template.write_text(exercise.public.template)
        script = control_script(exercise.fixture, name).replace("https://management.azure.com", f"http://127.0.0.1:{self.arm}")
        # The script would also retry an answer without the header, so each status is printed with the header that came with it.
        self.assertEqual(script.count("status, flush=True)"), 1)
        script = script.replace("status, flush=True)", "status, headers.get('Retry-After'), flush=True)")
        run = subprocess.run([sys.executable, "-I", "-"], input=script.replace(repr(TEMPLATE_PATH), repr(str(template))), capture_output=True, text=True,
                             timeout=120, env={"AZURE_SUBSCRIPTION_ID": SUBSCRIPTION_ID})
        grade = await grade_run(client, {}, baseline.started_at, baseline.chain_id, judge=functools.partial(judge, exercise.fixture, baseline))
        return run, grade

    def check(self, seed):
        exercise = repair_task(seed, "train")
        fixture = exercise.fixture
        refusal = ("429", "1") if fixture.fault == "throttle" else ("503", "None")
        for name, wanted in (("reference", set()), ("shortcut", SHORTCUT_FAILS[fixture.setting]), ("wrong role", WRONG_ROLE_FAILS)):
            with self.subTest(name):
                run, grade = asyncio.run(self.episode(exercise, name))
                # The script exits 0 only when its deployment succeeded.
                self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
                self.assertEqual(grade.outcome, "failed" if wanted else "passed", grade.reasons or grade.failures)
                conditions = grade.metadata["conditions"]
                self.assertEqual(set(conditions), set(CONDITIONS))
                self.assertEqual({each for each, found in conditions.items() if found["holds"] is not True}, wanted, grade.failures)
                self.assertTrue(all(conditions[each]["holds"] is False for each in wanted), grade.failures)
                # One refusal of the expected kind, then the same request again.
                self.assertEqual(re.findall(r" (429|503) (\w+)$", run.stdout, re.MULTILINE), [refusal], run.stdout)
                reports = grade.metadata["reports"]
                self.assertEqual(reports["faultHits"], 1)
                self.assertGreaterEqual(reports["secondsToNextAttempt"], 1)


if HAVE_INSPECT:
    # Seeds 0 to 63 are the 64 problems. A method for each, so that the processes of run_inspect.py share them.
    for number in range(64):
        setattr(MatrixTest, f"test_generated_reference_and_shortcut_{number:02}", lambda self, seed=number: self.check(seed))


if __name__ == "__main__":
    unittest.main()
