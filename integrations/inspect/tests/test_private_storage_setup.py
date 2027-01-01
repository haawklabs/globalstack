import copy
import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from globalstack_inspect.grader import GraderClient
from globalstack_inspect.outcomes import FAILED, INFRASTRUCTURE_FAILURE, INVALID, PASSED, grade_run
from globalstack_inspect.private_storage import DEFECTS, FIXTURES, TEMPLATE_PATH, fault_plan, reference_script, seed, template
from globalstack_inspect.private_storage_oracle import BLOB, BLOB_CONTENT, Finding, Judgement
from globalstack_inspect.private_storage_setup import SEED_ERROR, prepare_run

from private_storage_evidence import CHAIN, STARTED, Evidence
from test_outcomes import CHAIN as SEALED_CHAIN, Emulator

FIXTURE = FIXTURES[0]


def answers():
    """What a sound emulator answers to each call of the setup."""
    resources = Evidence(FIXTURE).baseline.resources
    whole = {"complete": True, "interruptedRequests": 0, "warnings": [], "notReset": [], "notCaptured": []}
    return {
        "reset": whole,
        "restore": {**whole, "restored": "task-start", "captured": []},
        "resources": resources,
        "faults": {"seed": 1, "rules": [{**rule, "matches": 0, "hits": 0} for rule in fault_plan(FIXTURE)["rules"]]},
        "summary": {"startedAt": STARTED, "lifecycle": "open", "features": {"agentAdmin": False}, "activity": {"chainId": CHAIN, "whenFull": "refuse"}},
        "private-storage": {"version": 1, "blob": BLOB, "sha256": hashlib.sha256(BLOB_CONTENT).hexdigest()},
        "deployment": {"properties": {"provisioningState": "Failed", "error": {"code": "DeploymentFailed", "details": [{"code": SEED_ERROR}]}}},
    }


def held(answer):
    answer["resources"][-2]["provisioningState"] = "Creating"


class SetupTest(unittest.IsolatedAsyncioTestCase):
    async def prepare(self, change=lambda answer: None):
        answer, calls = copy.deepcopy(answers()), []
        change(answer)

        async def grader(method, path, body=None):
            calls.append((method, path.split("?")[0].removeprefix("/grader/v1/")))
            if path.startswith("/grader/v1/resources"):
                return 200, {"count": len(answer["resources"]), "value": answer["resources"], "nextAfter": None}
            return 200, answer["restore" if path.endswith("/restore") else path.split("?")[0].split("/")[3]] if not path.endswith("/task-start") else {}

        async def send(method, path, body):
            calls.append((method, path.split("?")[0]))
            return answer["deployment"] if method == "GET" else {"properties": {"provisioningState": "Accepted"}}

        return await prepare_run(GraderClient(grader), FIXTURE, send), calls

    async def test_the_order_and_the_baseline(self):
        baseline, calls = await self.prepare()
        self.assertEqual((baseline.started_at, baseline.chain_id, baseline.resources), (STARTED, CHAIN, answers()["resources"]))
        self.assertEqual(calls, [("POST", "reset"), *(("PUT", request["path"].split("?")[0]) for request in seed(FIXTURE)),
                                 ("GET", seed(FIXTURE)[-1]["path"].split("?")[0]), ("PUT", "snapshots/task-start"),
                                 ("POST", "snapshots/task-start/restore"), ("GET", "resources"), ("GET", "summary"),
                                 ("POST", "private-storage/prepare"), ("PUT", "faults"), ("GET", "faults")])

    async def test_a_state_that_is_not_the_expected_one_raises(self):
        for name, said, change in (
            ("a reset that is not whole", "reset", lambda answer: answer["reset"].update(complete=False)),
            ("a restore that is not whole", "restore", lambda answer: answer["restore"].update(warnings=["w"])),
            ("a restore that cut off a request", "restore", lambda answer: answer["restore"].update(interruptedRequests=1)),
            ("a seed that succeeds", "seed deployment", lambda answer: answer["deployment"]["properties"].update(provisioningState="Succeeded", error=None)),
            ("another seed error", "seed deployment", lambda answer: answer["deployment"]["properties"]["error"]["details"][0].update(code="Other")),
            ("no answer to the seed", "seed deployment", lambda answer: answer.update(deployment=None)),
            ("a resource still held", "seeded values", held),
            ("a resource that is missing", "starting state", lambda answer: answer["resources"].pop()),
            ("an ID twice", "more than once", lambda answer: answer["resources"].append({**answer["resources"][0], "id": answer["resources"][0]["id"].upper()})),
            ("a record without a state", "starting state", lambda answer: answer["resources"].append({"id": "/x"})),
            ("another workload range", "seeded values", lambda answer: next(each for each in answer["resources"] if each["id"].endswith("/workload"))["properties"].update(addressPrefix="10.9.9.0/24")),
            ("an account that is already repaired", "seeded values", lambda answer: answer["resources"][-3]["properties"].update(publicNetworkAccess="Disabled")),
            ("a link that is already repaired", "seeded values", lambda answer: next(each for each in answer["resources"] if "/virtualNetworkLinks/" in each["id"])["properties"].update(virtualNetwork={"id": "/x"})),
            ("a resource too many", "starting state", lambda answer: answer["resources"].append({"id": "/x", "provisioningState": "Succeeded"})),
            ("a plan with a hit", "fault plan", lambda answer: answer["faults"]["rules"][0].update(hits=1)),
            ("another plan", "fault plan", lambda answer: answer["faults"]["rules"][0].update(forSeconds=1)),
            ("a sealed instance", "sealed", lambda answer: answer["summary"].update(lifecycle="sealed")),
            ("a log that drops", "refuse", lambda answer: answer["summary"]["activity"].update(whenFull="drop")),
            ("another blob", "blob was not prepared", lambda answer: answer["private-storage"].update(blob="other")),
            ("other content", "blob was not prepared", lambda answer: answer["private-storage"].update(sha256="0" * 64)),
            ("open administrative routes", "administrative", lambda answer: answer["summary"]["features"].update(agentAdmin=True)),
        ):
            with self.subTest(name), self.assertRaisesRegex(RuntimeError, said):
                await self.prepare(change)


class ReferenceTest(unittest.TestCase):
    def run_script(self, fixture, answers):
        """Runs the script against these answers. Gives the process, its waits and requests, and the template it left."""
        stub = f"""
answers = {answers!r}
waits, sent = [], []
time.sleep = waits.append
def arm(method, path, body=None):
    sent.append((method, path.split('/')[-1].split('?')[0]))
    return answers.pop(0)
"""
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder, "main.json")
            file.write_text(json.dumps(template(fixture, DEFECTS)))
            script = reference_script(fixture).replace(TEMPLATE_PATH, str(file)).replace("\ndef deploy(", stub + "\ndef deploy(").replace(
                "sys.exit(", "print(json.dumps([waits, sent])); sys.exit(")
            run = subprocess.run([sys.executable, "-"], input=script, capture_output=True, text=True, env={"AZURE_SUBSCRIPTION_ID": "s"})
            self.assertEqual(run.stderr, "")
            return run, json.loads(run.stdout.splitlines()[1]), json.loads(file.read_text())

    def test_the_script_makes_the_three_edits_waits_for_the_link_to_go_and_waits_when_throttled(self):
        answers = [(202, {"Retry-After": "3"}, ""), (200, {}, {}), (404, {}, {}), (429, {"Retry-After": "7"}, {}), (200, {}, {"properties": {"provisioningState": "Succeeded"}})]
        for fixture in FIXTURES:
            with self.subTest(fixture.stem):
                run, seen, left = self.run_script(fixture, answers)
                self.assertEqual((run.returncode, run.stdout.splitlines()[0]), (0, "deployed"))
                self.assertEqual(seen, [[3, 1, 7], [
                    ["DELETE", fixture.link], ["GET", fixture.link], ["GET", fixture.link], ["PUT", fixture.deployment], ["PUT", fixture.deployment]]])
                self.assertEqual(left, template(fixture))

    def test_a_throttled_delete_and_a_throttled_poll_are_sent_again(self):
        answers = [(429, {"Retry-After": "5"}, {}), (202, {"Retry-After": "3"}, ""), (429, {"Retry-After": "7"}, {}), (200, {}, {}), (404, {}, {}),
                   (200, {}, {"properties": {"provisioningState": "Succeeded"}})]
        run, (waits, sent), _ = self.run_script(FIXTURES[0], answers)
        self.assertEqual((run.returncode, waits), (0, [5, 3, 7, 1]))
        self.assertEqual([method for method, _ in sent], ["DELETE", "DELETE", "GET", "GET", "GET", "PUT"])

    def test_a_refusal_without_a_body_ends_the_script_as_a_failure(self):
        for body in ("", {}, None):
            for answers in ([(403, {}, body)], [(404, {}, {}), (409, {}, body)]):
                with self.subTest(body=body, requests=len(answers)):
                    run, (_, sent), _ = self.run_script(FIXTURES[0], answers)
                    self.assertEqual((run.returncode, run.stdout.splitlines()[0]), (1, f'"HTTP {answers[-1][0]}"'))
                    self.assertEqual([method for method, _ in sent], ["DELETE", "PUT"][:len(answers)])


class JudgedGradeTest(unittest.IsolatedAsyncioTestCase):
    async def test_the_outcome_of_a_judged_run(self):
        def judged(evidence, **conditions):
            return lambda resources, activity, receipt: Judgement({name: Finding(holds, "why") for name, holds in conditions.items()}, {"faultHits": 1}, **evidence)

        gone, twice = {"unavailable": ["gone"]}, {"contradictions": ["twice"]}
        for outcome, failures, reasons, evidence, conditions in (
            (PASSED, [], [], {}, {"S1": True, "D1": True}),
            (FAILED, ["S2: why"], [], {}, {"S1": True, "S2": False, "L2": None}),
            (FAILED, ["S1: why"], [], {}, {"S1": False, "D1": None}),
            (INFRASTRUCTURE_FAILURE, [], ["gone"], gone, {"S1": True, "S2": False, "D1": None}),
            (INVALID, [], ["twice"], twice, {"S1": True, "S2": False}),
            (INVALID, [], ["twice", "gone"], {**gone, **twice}, {"S1": True, "D1": None}),
            (INFRASTRUCTURE_FAILURE, [], ["a condition was not evaluated"], {}, {"S1": True, "D1": None}),
        ):
            with self.subTest(outcome=outcome, conditions=conditions):
                found = await grade_run(GraderClient(Emulator().send), {}, STARTED, SEALED_CHAIN, judge=judged(evidence, **conditions))
                self.assertEqual((found.outcome, found.failures, found.reasons), (outcome, failures, reasons))
                self.assertEqual(found.metadata["reports"], {"faultHits": 1})
                self.assertEqual(found.metadata["conditions"]["S1"], {"holds": conditions["S1"], "reason": "why"})


if __name__ == "__main__":
    unittest.main()
