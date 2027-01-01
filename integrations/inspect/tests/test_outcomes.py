import asyncio
import copy
import hashlib
import importlib
import unittest
from unittest import mock

from globalstack_inspect.grader import GraderClient, canonical_json, entry_hash, genesis_hash
from globalstack_inspect.outcomes import FAILED, INFRASTRUCTURE_FAILURE, INVALID, PASSED, REPLACED, RESTARTED, grade_run

# With Inspect installed the package has a function named `grader`, which hides the module.
grader_module = importlib.import_module("globalstack_inspect.grader")

STARTED = "2026-01-01T00:00:00.000Z"
SEALED = "2026-01-01T00:05:00.000Z"
LATER = "2026-01-02T00:00:00.000Z"
CHAIN = "chain-1"
GROUP = {"id": "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/app", "name": "app",
         "type": "Microsoft.Resources/resourceGroups", "location": "eastus"}
EXPECT = {"resources": [{"type": "Microsoft.Resources/resourceGroups", "name": "app"}]}
SEAL, SEALED_RESOURCES, SEALED_ACTIVITY, SUMMARY = "/grader/v1/seal", "/grader/v1/seal/resources", "/grader/v1/seal/activity", "/grader/v1/summary"
NOT_SEALED = (409, {"error": {"code": "NotSealed"}})


def hash_of(resources):
    return hashlib.sha256(canonical_json(list(resources)).encode("utf-8")).hexdigest()


def log(resources=(GROUP,), chain=CHAIN, dropped=0, cut=0, refused=0):
    """One page of a sealed log that verifies: one request that was answered, one for each cut off, and the seal."""
    entries = []
    for status in (201, *[0] * cut):
        seq = len(entries) + 1
        entries.append({"seq": seq, "phase": "arrival", "listener": "arm", "method": "PUT", "path": f"/x/{seq}"})
        entries.append({"seq": seq + 1, "phase": "completion", "arrival": seq, "listener": "arm", "status": status})
    entries.append({"seq": len(entries) + 1, "phase": "seal", "listener": "grader", "time": SEALED,
                    "stateHash": hash_of(resources), "resources": len(resources), "drained": cut == 0, "cut": cut, "refused": refused})
    previous = genesis = genesis_hash(chain)
    for entry in entries:
        previous = entry["hash"] = entry_hash(previous, entry)
    return {"chainId": chain, "genesis": genesis, "head": previous, "count": len(entries), "dropped": dropped,
            "lastDroppedHash": None, "previousHash": genesis, "entries": entries, "nextAfter": None, "resetFrom": None}


class Emulator:
    """Answers the calls a scorer makes. Each answer can be replaced by another, an exception or a coroutine function."""

    def __init__(self, resources=(GROUP,), page=None, started=STARTED, cut=0, refused=0):
        page = page or log(resources, cut=cut, refused=refused)
        self.receipt = {"sealed": SEALED, "startedAt": started, **{key: page[key] for key in ("chainId", "genesis", "head", "count")},
                        "stateHash": hash_of(resources), "drained": cut == 0, "cut": cut, "refused": refused, "resources": len(resources)}
        self.answers = {
            SEAL: (200, self.receipt),
            SEALED_RESOURCES: (200, {"count": len(resources), "value": list(resources), "nextAfter": None}),
            SEALED_ACTIVITY: (200, page),
            SUMMARY: (200, {"startedAt": started, "activity": {"chainId": page["chainId"], "refused": {"count": 0, "first": None}}, "faults": None}),
        }
        self.calls = []

    async def send(self, method, path, body=None):
        route = path.split("?")[0]
        self.calls.append((method, route))
        # A route without an answer here, such as the live list, fails the test that made the scorer read it.
        answer = self.answers.get((method, route)) or self.answers[route]
        if isinstance(answer, BaseException):
            raise answer
        if callable(answer):
            return await answer()
        return copy.deepcopy(answer)


async def grade(emulator, started=STARTED, chain=CHAIN, setup_failure=None, expect=EXPECT):
    return await grade_run(GraderClient(emulator.send), expect, started, chain, setup_failure)


class OutcomeTest(unittest.IsolatedAsyncioTestCase):
    async def test_passed_and_failed_need_whole_evidence(self):
        emulator = Emulator()
        passed = await grade(emulator)
        self.assertEqual((passed.outcome, passed.failures, passed.reasons), (PASSED, [], []))
        self.assertEqual({key: passed.metadata[key] for key in ("outcome", "chainVerified", "sealed", "drained", "cut", "refused", "openRequests", "refusedRequests", "resources")},
                         {"outcome": PASSED, "chainVerified": True, "sealed": SEALED, "drained": True, "cut": 0, "refused": 0, "openRequests": 0,
                          "refusedRequests": 0, "resources": {"count": 1, "byType": {"Microsoft.Resources/resourceGroups": 1}}})
        self.assertEqual(emulator.calls[0], ("POST", SEAL))
        self.assertEqual({route for _, route in emulator.calls}, {SEAL, SEALED_ACTIVITY, SEALED_RESOURCES, SUMMARY})
        failed = await grade(Emulator(resources=()))
        self.assertEqual((failed.outcome, len(failed.failures), failed.reasons), (FAILED, 1, []))

    async def test_a_seal_that_fails_is_an_infrastructure_failure(self):
        for answer in ((500, {"error": {"code": "SealFailed"}}), (409, {"error": {"code": "SealInProgress"}}), (200, "not json"), (200, None), (200, {"sealed": "x"})):
            emulator = Emulator(resources=())
            emulator.answers[SEAL] = answer
            result = await grade(emulator)
            self.assertEqual((result.outcome, result.failures), (INFRASTRUCTURE_FAILURE, []), answer)
            self.assertTrue(result.reasons[0].startswith("seal: "), result.reasons)
            # Nothing is graded from the live state instead.
            self.assertEqual(emulator.calls, [("POST", SEAL), ("GET", SUMMARY)])

    async def test_a_seal_without_an_answer_is_followed_to_its_receipt(self):
        for lost in (TimeoutError("timed out"), ConnectionResetError("reset"), RuntimeError("call inside the container failed")):
            emulator = Emulator()
            answers = iter([(404, {"error": {"code": "NotSealed"}}), TimeoutError("still copying")])

            async def receipt():
                answer = next(answers, (200, emulator.receipt))
                if isinstance(answer, Exception):
                    raise answer
                return answer

            emulator.answers.update({("POST", SEAL): lost, SEAL: receipt})
            with mock.patch.object(grader_module, "SEAL_POLL_SECONDS", 0.001):
                result = await grade(emulator)
            self.assertEqual((result.outcome, result.metadata["sealed"]), (PASSED, emulator.receipt["sealed"]))
            self.assertEqual(emulator.calls[:4], [("POST", SEAL), *[("GET", SEAL)] * 3])

    async def test_a_seal_that_never_answers_is_an_infrastructure_failure(self):
        for later in ((404, {"error": {"code": "NotSealed"}}), ConnectionRefusedError("refused"), lambda: asyncio.sleep(60)):
            emulator = Emulator(resources=())
            emulator.answers.update({("POST", SEAL): TimeoutError("timed out"), SEAL: later})
            with mock.patch.multiple(grader_module, SEAL_WAIT_SECONDS=0.05, SEAL_POLL_SECONDS=0.01):
                result = await asyncio.wait_for(grade(emulator), 10)
            self.assertEqual((result.outcome, result.reasons, result.failures), (INFRASTRUCTURE_FAILURE, ["seal: TimeoutError: timed out"], []))
            self.assertIn(("GET", SEAL), emulator.calls)

    async def test_a_partial_receipt_still_shows_a_restart_or_a_replaced_chain(self):
        for started, chain, outcome, reason in ((LATER, "chain-2", INFRASTRUCTURE_FAILURE, RESTARTED), (STARTED, "chain-2", INVALID, REPLACED),
                                                (None, "chain-2", INVALID, REPLACED), (LATER, None, INFRASTRUCTURE_FAILURE, RESTARTED),
                                                (STARTED, CHAIN, INFRASTRUCTURE_FAILURE, "seal: the answer is not a receipt")):
            emulator = Emulator(resources=())
            receipt = {**emulator.receipt, "startedAt": started, "chainId": chain}
            del receipt["stateHash"]
            emulator.answers.update({SEAL: (200, receipt), SUMMARY: ConnectionResetError("reset")})
            result = await grade(emulator)
            self.assertEqual((result.outcome, result.reasons[0], result.failures), (outcome, reason, []))

    async def test_a_frozen_read_that_fails_is_an_infrastructure_failure(self):
        for route in (SEALED_RESOURCES, SEALED_ACTIVITY):
            for answer in (ConnectionRefusedError("refused"), TimeoutError("timed out"), RuntimeError("call inside the container failed"),
                           (500, {"error": "x"}), (200, "not json"), (200, None), (200, {"raw": "<html>"}), (200, {"entries": "x"})):
                emulator = Emulator(resources=())
                emulator.answers[route] = answer
                result = await grade(emulator)
                self.assertEqual((result.outcome, result.failures), (INFRASTRUCTURE_FAILURE, []), (route, answer))
                self.assertTrue(result.reasons, (route, answer))

    async def test_the_storage_evidence_in_the_receipt_must_match_the_hashed_seal(self):
        for receipt_access, outcome in (({"version": 1}, PASSED), ({"version": True}, INVALID), (None, INVALID)):
            with self.subTest(receipt_access=receipt_access):
                page = log()
                last = page["entries"][-1]
                last["privateStorageAccess"] = {"version": 1}
                page["head"] = last["hash"] = entry_hash(page["entries"][-2]["hash"], last)
                emulator = Emulator(page=page)
                if receipt_access is not None:
                    emulator.receipt["privateStorageAccess"] = receipt_access
                self.assertEqual((await grade(emulator)).outcome, outcome)

    async def test_a_page_of_the_sealed_chain_without_entries_is_missing_evidence(self):
        emulator = Emulator()
        emulator.answers[SEALED_ACTIVITY] = (200, {**log(), "entries": "x"})
        self.assertEqual((await grade(emulator)).outcome, INFRASTRUCTURE_FAILURE)

    async def test_the_receipt_shows_a_restart_or_a_replaced_chain(self):
        restarted = await grade(Emulator(started=LATER, page=log(chain="chain-2")))
        self.assertEqual((restarted.outcome, restarted.reasons), (INFRASTRUCTURE_FAILURE, [RESTARTED]))
        for resources in ((GROUP,), ()):
            replaced = await grade(Emulator(resources, page=log(resources, chain="chain-2")))
            self.assertEqual((replaced.outcome, replaced.reasons, replaced.failures), (INVALID, [REPLACED], []))

    async def test_a_setup_that_failed_or_did_not_run_is_an_infrastructure_failure(self):
        for given in ({"setup_failure": "RuntimeError: reset incomplete"}, {"started": None, "chain": None}, {"started": None}, {"chain": None}):
            emulator = Emulator()
            result = await grade(emulator, **given)
            self.assertEqual((result.outcome, result.metadata["outcome"], len(result.reasons)), (INFRASTRUCTURE_FAILURE, INFRASTRUCTURE_FAILURE, 1))
            # A scorer called without a run must not end one.
            self.assertEqual(emulator.calls, [])

    async def test_the_summary_tells_a_restart_or_a_reset_from_a_call_that_failed(self):
        failures = {SEAL: (500, {"error": {"code": "SealFailed"}}), SEALED_RESOURCES: NOT_SEALED, SEALED_ACTIVITY: NOT_SEALED}
        for route, answer in failures.items():
            for change, outcome, reason in (({"startedAt": LATER, "activity": {"chainId": "chain-2"}}, INFRASTRUCTURE_FAILURE, RESTARTED),
                                            ({"startedAt": LATER}, INFRASTRUCTURE_FAILURE, RESTARTED),
                                            ({"startedAt": STARTED, "activity": {"chainId": "chain-2"}}, INVALID, REPLACED)):
                emulator = Emulator(resources=())
                emulator.answers.update({route: answer, SUMMARY: (200, change)})
                result = await grade(emulator)
                self.assertEqual((result.outcome, result.reasons[0], result.failures), (outcome, reason, []), (route, change))

    async def test_whole_frozen_evidence_needs_nothing_from_the_live_instance(self):
        reset = (200, {"startedAt": STARTED, "activity": {"chainId": "chain-2", "refused": {"count": 9}}, "faults": {"rules": 1, "hits": 9}})
        for answer in (reset, ConnectionResetError("reset"), (500, {}), (200, []), (200, {"startedAt": STARTED, "activity": []})):
            emulator = Emulator()
            emulator.answers[SUMMARY] = answer
            result = await grade(emulator)
            self.assertEqual(result.outcome, PASSED, answer)
            # The counters of another chain are not this run's.
            self.assertFalse({"faults", "refusedRequests"} & set(result.metadata), answer)

    async def test_a_write_after_the_seal_does_not_change_the_grade(self):
        for frozen, live, outcome in (((), (GROUP,), FAILED), ((GROUP,), (), PASSED)):
            emulator = Emulator(resources=frozen)
            emulator.answers["/grader/v1/resources"] = (200, {"count": len(live), "value": list(live), "nextAfter": None})
            emulator.answers["/grader/v1/activity"] = (200, log(live, cut=3))
            result = await grade(emulator)
            self.assertEqual((result.outcome, result.metadata["resources"]["count"]), (outcome, len(frozen)))

    async def test_grading_again_gives_the_same_grade(self):
        emulator = Emulator()
        self.assertEqual(await grade(emulator), await grade(emulator))

    async def test_requests_cut_by_the_seal_are_in_the_metadata_and_count_as_unanswered(self):
        emulator = Emulator(cut=2, refused=5)
        result = await grade(emulator, expect={**EXPECT, "activity": [{"method": "PUT", "status": 0, "min": 2, "max": 2}]})
        self.assertEqual([result.outcome, *(result.metadata[key] for key in ("drained", "cut", "refused", "openRequests"))], [PASSED, False, 2, 5, 0])

    async def test_a_check_that_nothing_happened_counts_a_request_cut_by_the_seal_unless_it_names_a_status(self):
        none = {"method": "PUT", "pathContains": "/x/3", "min": 0, "max": 0}
        self.assertEqual((await grade(Emulator(), expect={"activity": [none]})).outcome, PASSED)
        self.assertEqual((await grade(Emulator(cut=1), expect={"activity": [none]})).outcome, FAILED)
        self.assertEqual((await grade(Emulator(cut=1), expect={"activity": [{**none, "status": 201}]})).outcome, PASSED)

    async def test_requests_refused_from_a_full_log_change_no_outcome(self):
        def full(count, resources=(GROUP,)):
            emulator = Emulator(resources=resources)
            emulator.answers[SUMMARY][1]["activity"]["refused"] = {"count": count, "first": None}
            return emulator

        at_most = {"resources": EXPECT["resources"], "activity": [{"method": "DELETE", "min": 0, "max": 0}]}
        # A refused request was not carried out, so a flood after the task was done changes nothing about what was done.
        for expect in (EXPECT, at_most):
            result = await grade(full(40), expect=expect)
            self.assertEqual([result.outcome, result.metadata["refusedRequests"]], [PASSED, 40])
        # And a flood does not take a failed run out of the scored set, with or without a check that counts at most.
        for expect in (EXPECT, at_most):
            result = await grade(full(40, resources=()), expect=expect)
            self.assertEqual([result.outcome, result.reasons, len(result.failures)], [FAILED, [], 1])

    async def test_a_log_that_contradicts_itself_is_invalid(self):
        for resources in ((GROUP,), ()):
            edited, truncated = log(resources), log(resources)
            edited["entries"][1]["status"] = 200
            truncated["entries"].pop()
            for name, page in (("edited", edited), ("truncated", truncated), ("dropped", log(resources, dropped=2))):
                result = await grade(Emulator(resources, page=page))
                self.assertEqual((result.outcome, result.failures), (INVALID, []), name)

    async def test_a_frozen_copy_that_is_not_the_receipts_is_invalid(self):
        def other_state(emulator):
            emulator.answers[SEALED_RESOURCES] = (200, {"count": 1, "value": [{**GROUP, "location": "westus"}], "nextAfter": None})

        def later_log(emulator):
            emulator.answers[SEALED_ACTIVITY] = (200, log(chain="chain-2"))

        def later_seal(emulator):
            # The same state sealed again after a reset: only the receipt the instance gives now shows it.
            answers = iter([emulator.answers[SEAL], (200, {**emulator.receipt, "chainId": "chain-2", "genesis": genesis_hash("chain-2")})])

            async def seal():
                return next(answers)

            emulator.answers[SEAL] = seal

        def other_genesis(emulator):
            emulator.receipt["genesis"] = genesis_hash("chain-2")

        for change, said in ((other_state, "stateHash"), (later_log, "not the one the receipt was given for"), (later_seal, "sealed again"), (other_genesis, "receipt was given for")):
            emulator = Emulator()
            change(emulator)
            result = await grade(emulator)
            self.assertEqual((result.outcome, result.failures), (INVALID, []), change.__name__)
            self.assertIn(said, result.reasons[0])

    async def test_a_contradiction_stays_invalid_when_another_read_fails(self):
        emulator = Emulator(page=log(dropped=1))
        emulator.answers[SEALED_RESOURCES] = ConnectionResetError("reset")
        result = await grade(emulator)
        self.assertEqual(result.outcome, INVALID)
        self.assertTrue(any(reason.startswith("resources:") for reason in result.reasons), result.reasons)

    async def test_an_instance_on_another_chain_that_refuses_the_seal_is_a_restart_or_a_replacement(self):
        for started, outcome, reason in ((LATER, INFRASTRUCTURE_FAILURE, RESTARTED), (STARTED, INVALID, REPLACED)):
            emulator = Emulator()
            emulator.answers[SEAL] = (409, {"error": {"code": "ChainMismatch"}, "startedAt": started, "chainId": "chain-2"})
            result = await grade(emulator)
            self.assertEqual((result.outcome, result.failures), (outcome, []))
            self.assertEqual(result.reasons, [reason])

    async def test_a_restart_comes_before_a_contradiction(self):
        self.assertEqual((await grade(Emulator(started=LATER, page=log(dropped=1)))).outcome, INFRASTRUCTURE_FAILURE)

    async def test_resources_that_are_not_resources_are_missing_evidence_even_when_nothing_is_expected(self):
        for value in ("text", "", {}, {"a": 1}, [1, 2], [None]):
            emulator = Emulator()
            emulator.answers[SEALED_RESOURCES] = (200, {"value": value})
            self.assertEqual((await grade(emulator, expect={})).outcome, INFRASTRUCTURE_FAILURE, value)
        # Also when they are what was sealed.
        self.assertEqual((await grade(Emulator(resources=(1, 2)), expect={})).outcome, INFRASTRUCTURE_FAILURE)

    async def test_an_unscored_run_lists_no_task_failure(self):
        expect = {"resources": EXPECT["resources"], "activity": [{"min": "not a number"}]}
        result = await grade(Emulator(resources=()), expect=expect)
        self.assertEqual((result.outcome, result.failures), (INFRASTRUCTURE_FAILURE, []))

    async def test_cancellation_is_not_swallowed(self):
        emulator = Emulator()
        emulator.answers[SEAL] = lambda: asyncio.sleep(60)
        task = asyncio.ensure_future(grade(emulator))
        await asyncio.sleep(0.05)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task


if __name__ == "__main__":
    unittest.main()
