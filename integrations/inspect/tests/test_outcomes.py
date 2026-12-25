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
        # Requests arrive and complete in turn: odd entries are arrivals, each even one completes the entry before it.
        entry = ({"seq": seq, "phase": "arrival", "listener": "arm", "method": "PUT", "path": f"/x/{seq}"} if seq % 2
                 else {"seq": seq, "phase": "completion", "arrival": seq - 1, "listener": "arm", "status": 201})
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


async def grade(emulator, started=STARTED, chain=CHAIN, setup_failure=None, expect=EXPECT):
    return await grade_run(GraderClient(emulator.send), expect, started, chain, setup_failure)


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

    async def test_a_call_that_times_out_in_the_transport_is_missing_evidence(self):
        emulator = Emulator()
        emulator.answers["/grader/v1/resources"] = TimeoutError("timed out")
        self.assertEqual((await grade(emulator)).outcome, INFRASTRUCTURE_FAILURE)

    async def test_an_unreadable_log_page_is_missing_evidence_not_a_contradiction(self):
        for body in ({"raw": "<html>"}, {"entries": "x"}):
            emulator = Emulator()
            emulator.answers["/grader/v1/activity"] = (200, body)
            self.assertEqual((await grade(emulator)).outcome, INFRASTRUCTURE_FAILURE, body)

    async def test_a_restart_or_reset_between_the_reads_is_seen(self):
        for change, expected in (({"startedAt": "2026-01-02T00:00:00.000Z", "activity": {"chainId": "chain-2"}}, INFRASTRUCTURE_FAILURE),
                                 ({"startedAt": STARTED, "activity": {"chainId": "chain-2"}}, INVALID)):
            emulator = Emulator(resources=())
            first = emulator.answers["/grader/v1/summary"]
            answers = iter([first, (200, change)])

            async def summary():
                return next(answers)

            emulator.answers["/grader/v1/summary"] = summary
            result = await grade(emulator)
            self.assertEqual((result.outcome, result.failures), (expected, []))
            self.assertEqual(emulator.calls, ["/grader/v1/summary", "/grader/v1/activity", "/grader/v1/resources", "/grader/v1/summary"])

    async def test_a_restart_or_a_setup_that_failed_is_an_infrastructure_failure(self):
        self.assertEqual((await grade(Emulator(started="2026-01-02T00:00:00.000Z", page=log(chain="chain-2")))).outcome, INFRASTRUCTURE_FAILURE)
        self.assertEqual((await grade(Emulator(), setup_failure="RuntimeError: reset incomplete")).outcome, INFRASTRUCTURE_FAILURE)
        self.assertEqual((await grade(Emulator(), started=None, chain=None)).outcome, INFRASTRUCTURE_FAILURE)

    async def test_requests_refused_from_a_full_log_undo_only_a_check_that_counts_at_most(self):
        def full(count):
            emulator = Emulator()
            emulator.answers["/grader/v1/summary"] = (200, {"startedAt": STARTED, "activity": {"chainId": CHAIN, "refused": {"count": count, "first": None}}})
            return emulator

        at_least = {"resources": EXPECT["resources"], "activity": [{"method": "PUT", "min": 1}]}
        at_most = {"resources": EXPECT["resources"], "activity": [{"method": "DELETE", "min": 0, "max": 0}]}
        # A flood after the task was done changes nothing about what was done.
        result = await grade(full(40), expect=at_least)
        self.assertEqual([result.outcome, result.metadata["refusedRequests"]], [PASSED, 40])
        self.assertEqual((await grade(full(0), expect=at_most)).outcome, PASSED)
        # No entry of a refused request exists, so "no DELETE was sent" is not something this log can show.
        result = await grade(full(40), expect=at_most)
        self.assertEqual([result.outcome, result.failures], [INVALID, []])
        self.assertIn("40 requests were refused", result.reasons[0])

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

    async def test_a_partial_summary_still_shows_a_restart_or_a_replaced_chain(self):
        restarted = Emulator(page=log(dropped=1))
        restarted.answers["/grader/v1/summary"] = (200, {"startedAt": "2026-01-02T00:00:00.000Z"})
        self.assertEqual((await grade(restarted)).outcome, INFRASTRUCTURE_FAILURE)
        replaced = Emulator()
        replaced.answers["/grader/v1/summary"] = (200, {"startedAt": STARTED, "activity": {"chainId": "chain-2"}})
        replaced.answers["/grader/v1/activity"] = ConnectionResetError("reset")
        self.assertEqual((await grade(replaced)).outcome, INVALID)
        for partial in ({"startedAt": STARTED, "activity": {}}, {"startedAt": STARTED}, {"activity": {"chainId": CHAIN}}, []):
            emulator = Emulator()
            emulator.answers["/grader/v1/summary"] = (200, partial)
            self.assertEqual((await grade(emulator)).outcome, INFRASTRUCTURE_FAILURE, partial)

    async def test_resources_that_are_not_resources_are_missing_evidence_even_when_nothing_is_expected(self):
        for value in ("text", "", {}, {"a": 1}, [1, 2], [None]):
            emulator = Emulator()
            emulator.answers["/grader/v1/resources"] = (200, {"value": value})
            result = await grade_run(GraderClient(emulator.send), {}, STARTED, CHAIN)
            self.assertEqual(result.outcome, INFRASTRUCTURE_FAILURE, value)

    async def test_an_unscored_run_lists_no_task_failure(self):
        emulator = Emulator(resources=())
        expect = {"resources": EXPECT["resources"], "activity": [{"min": "not a number"}]}
        result = await grade_run(GraderClient(emulator.send), expect, STARTED, CHAIN)
        self.assertEqual((result.outcome, result.failures), (INFRASTRUCTURE_FAILURE, []))

    async def test_cancellation_is_not_swallowed(self):
        emulator = Emulator()
        emulator.answers["/grader/v1/summary"] = lambda: asyncio.sleep(60)
        task = asyncio.ensure_future(grade(emulator))
        await asyncio.sleep(0.05)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task


if __name__ == "__main__":
    unittest.main()
