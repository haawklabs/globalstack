import asyncio
import copy
import unittest

from globalstack_inspect.grader import GraderClient, entry_hash, genesis_hash
from globalstack_inspect.outcomes import FAILED, INFRASTRUCTURE_FAILURE, INVALID, PASSED, grade_run

STARTED = "2026-01-01T00:00:00.000Z"
CHAIN = "chain-1"
GROUP = {"id": "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/app", "name": "app",
         "type": "Microsoft.Resources/resourceGroups", "location": "eastus"}
EXPECT = {"resources": [{"type": "Microsoft.Resources/resourceGroups", "name": "app"}]}


def log(count=3, chain=CHAIN, dropped=0):
    """One page of a log that verifies."""
    previous = genesis = genesis_hash(chain)
    entries = []
    for seq in range(1, count + 1):
        entry = {"seq": seq, "method": "PUT", "path": f"/x/{seq}", "status": 201}
        previous = entry["hash"] = entry_hash(previous, entry)
        entries.append(entry)
    return {"chainId": chain, "genesis": genesis, "head": previous, "count": count, "dropped": dropped,
            "lastDroppedHash": None, "previousHash": genesis, "entries": entries, "nextAfter": None, "resetFrom": None}


class Emulator:
    """Answers the three reads a scorer makes. Each can be replaced by an answer, an exception or a delay."""

    def __init__(self, resources=(GROUP,), page=None, started=STARTED):
        self.page = page or log()
        self.answers = {
            "/grader/v1/summary": (200, {"startedAt": started, "activity": {"chainId": self.page["chainId"]}, "resources": {"count": len(resources)}}),
            "/grader/v1/resources": (200, {"count": len(resources), "value": list(resources)}),
            "/grader/v1/activity": (200, self.page),
        }
        self.calls = []

    async def send(self, method, path, body=None):
        route = path.split("?")[0]
        self.calls.append(route)
        answer = self.answers[route]
        if isinstance(answer, BaseException):
            raise answer
        if callable(answer):
            return await answer()
        return copy.deepcopy(answer)


async def grade(emulator, started=STARTED, chain=CHAIN, setup_failure=None, timeout=5):
    return await grade_run(GraderClient(emulator.send), EXPECT, started, chain, setup_failure, timeout)


class OutcomeTest(unittest.IsolatedAsyncioTestCase):
    async def test_passed_and_failed_need_whole_evidence(self):
        passed = await grade(Emulator())
        self.assertEqual((passed.outcome, passed.failures, passed.reasons), (PASSED, [], []))
        self.assertEqual(passed.metadata["outcome"], PASSED)
        self.assertTrue(passed.metadata["chainVerified"])
        failed = await grade(Emulator(resources=()))
        self.assertEqual(failed.outcome, FAILED)
        self.assertEqual(len(failed.failures), 1)
        self.assertEqual(failed.reasons, [])

    async def test_an_emulator_that_does_not_answer_is_an_infrastructure_failure(self):
        for route in ("/grader/v1/summary", "/grader/v1/resources", "/grader/v1/activity"):
            for answer in (ConnectionRefusedError("refused"), RuntimeError("call inside the container failed"), (500, {"error": "x"}), (200, "not json"), (200, None)):
                emulator = Emulator(resources=())
                emulator.answers[route] = answer
                result = await grade(emulator)
                self.assertEqual(result.outcome, INFRASTRUCTURE_FAILURE, (route, answer))
                self.assertEqual(result.failures, [], (route, answer))
                self.assertTrue(result.reasons, (route, answer))

    async def test_a_call_that_never_answers_is_bounded(self):
        emulator = Emulator()
        emulator.answers["/grader/v1/resources"] = lambda: asyncio.sleep(60)
        result = await asyncio.wait_for(grade(emulator, timeout=0.05), 5)
        self.assertEqual(result.outcome, INFRASTRUCTURE_FAILURE)
        self.assertIn("no answer within", result.reasons[0])

    async def test_a_restart_or_a_setup_that_failed_is_an_infrastructure_failure(self):
        self.assertEqual((await grade(Emulator(started="2026-01-02T00:00:00.000Z", page=log(chain="chain-2")))).outcome, INFRASTRUCTURE_FAILURE)
        self.assertEqual((await grade(Emulator(), setup_failure="RuntimeError: reset incomplete")).outcome, INFRASTRUCTURE_FAILURE)
        self.assertEqual((await grade(Emulator(), started=None, chain=None)).outcome, INFRASTRUCTURE_FAILURE)

    async def test_evidence_that_contradicts_itself_is_invalid(self):
        edited = log()
        edited["entries"][1]["status"] = 200
        truncated = log()
        truncated["entries"].pop()
        for name, page in (("edited", edited), ("truncated", truncated), ("dropped", log(dropped=2)), ("replaced", log(chain="chain-2"))):
            for resources in ((GROUP,), ()):
                result = await grade(Emulator(resources=resources, page=page))
                self.assertEqual(result.outcome, INVALID, name)
                self.assertEqual(result.failures, [], name)

    async def test_a_contradiction_stays_invalid_when_a_later_read_fails(self):
        emulator = Emulator(page=log(dropped=1))
        emulator.answers["/grader/v1/resources"] = ConnectionResetError("reset")
        result = await grade(emulator)
        self.assertEqual(result.outcome, INVALID)
        self.assertTrue(any(reason.startswith("resources:") for reason in result.reasons), result.reasons)

    async def test_a_restart_comes_before_a_contradiction(self):
        result = await grade(Emulator(started="2026-01-02T00:00:00.000Z", page=log(dropped=1)))
        self.assertEqual(result.outcome, INFRASTRUCTURE_FAILURE)


if __name__ == "__main__":
    unittest.main()
