import unittest

from globalstack_inspect.grader import GraderClient, entry_hash, genesis_hash, join_requests
from globalstack_inspect.checks import check_activity

CHAIN = "chain-1"


def arrival(seq, path="/x", listener="arm", **more):
    return {"seq": seq, "time": f"t{seq}", "phase": "arrival", "listener": listener, "method": "PUT", "path": path, "principal": None, **more}


def completion(seq, of, status=201, listener="arm", **more):
    return {"seq": seq, "time": f"t{seq}", "phase": "completion", "arrival": of, "listener": listener, "status": status,
            "durationMs": 1, "operation": None, "resourceId": None, **more}


def page(entries, dropped=0):
    previous = genesis = genesis_hash(CHAIN)
    chained = []
    for entry in entries:
        entry = dict(entry)
        previous = entry["hash"] = entry_hash(previous, entry)
        chained.append(entry)
    return {"chainId": CHAIN, "genesis": genesis, "head": previous, "count": len(entries) + dropped, "dropped": dropped,
            "lastDroppedHash": genesis if dropped else None, "previousHash": genesis, "entries": chained, "nextAfter": None, "resetFrom": None}


async def read(entries, dropped=0):
    async def send(method, path, body=None):
        return 200, page(entries, dropped)

    return await GraderClient(send).activity()


class RequestsTest(unittest.IsolatedAsyncioTestCase):
    def test_an_arrival_takes_what_its_completion_adds(self):
        requests, still_open, orphans, unknown = join_requests([
            arrival(1, "/a"), arrival(2, "/b", truncated=True), completion(3, 2, 404, faults=[{"rule": "r", "effect": "error"}]), completion(4, 1), arrival(5, "/c"),
            {"seq": 6, "time": "t6", "phase": "marker", "listener": "grader", "method": "POST", "path": "/grader/v1/reset", "status": 200, "operation": "GlobalStack/grader/reset"}])
        self.assertEqual([still_open, orphans, unknown], [1, 0, 0])
        # In the order they were answered, each under its arrival's number.
        self.assertEqual([(each["seq"], each["path"], each["status"]) for each in requests], [(2, "/b", 404), (1, "/a", 201), (6, "/grader/v1/reset", 200)])
        self.assertEqual(requests[0], {"seq": 2, "time": "t2", "listener": "arm", "method": "PUT", "path": "/b", "principal": None, "truncated": True,
                                       "status": 404, "durationMs": 1, "operation": None, "resourceId": None, "faults": [{"rule": "r", "effect": "error"}],
                                       "completedSeq": 3, "completedAt": "t3"})

    def test_a_completion_that_names_no_arrival_of_its_listener_is_not_a_request(self):
        for entries in ([completion(1, 7)], [arrival(1), completion(2, 1), completion(3, 1)], [arrival(1, listener="blob"), completion(2, 1)], [completion(1, 2), arrival(2)]):
            requests, _, orphans, _ = join_requests(entries)
            self.assertEqual([len(requests) + orphans, orphans >= 1], [len([e for e in entries if e["phase"] == "completion"]), True])
        # A completion of another listener does not use up the arrival: the right one still completes it.
        requests, still_open, orphans, _ = join_requests([arrival(1), completion(2, 1, listener="blob"), completion(3, 1, 200)])
        self.assertEqual([[each["status"] for each in requests], still_open, orphans], [[200], 0, 1])

    async def test_an_entry_of_no_known_phase_completes_nothing_and_fails_the_log(self):
        for phase in ("done", None, "Completion"):
            forged = {**completion(2, 1), "phase": phase}
            self.assertEqual(join_requests([arrival(1), forged]), ([], 1, 0, 1))
            # Also past the limit, where a completion without its arrival is expected and this is not.
            for dropped in (0, 3):
                activity = await read([arrival(dropped + 1), {**forged, "seq": dropped + 2, "arrival": dropped + 1}], dropped)
                self.assertEqual([activity.chain.ok, activity.chain.reason, activity.requests], [False, "1 entries have no known phase", []])

    async def test_checks_read_answered_requests_only(self):
        activity = await read([arrival(1, "/storage/create"), completion(2, 1, 201), arrival(3, "/storage/create")])
        self.assertEqual([activity.chain.ok, len(activity.entries), len(activity.requests), activity.open], [True, 3, 1, 1])
        self.assertEqual(check_activity([{"pathContains": "/storage/create", "status": 201, "max": 1}], activity.requests), [])
        self.assertEqual(len(check_activity([{"pathContains": "/storage/create", "min": 2}], activity.requests)), 1)

    async def test_a_whole_log_with_a_completion_out_of_place_does_not_verify(self):
        activity = await read([arrival(1), completion(2, 5)])
        self.assertEqual([activity.chain.ok, activity.chain.reason, activity.requests, activity.entries], [False, "1 completions name no arrival", [], []])
        # Past the limit the oldest kept entry can be such a completion; the dropped count already says the log is not whole.
        kept = await read([completion(8, 7), arrival(9), completion(10, 9)], dropped=7)
        self.assertEqual([kept.chain.ok, kept.chain.dropped, len(kept.requests)], [True, 7, 1])


if __name__ == "__main__":
    unittest.main()
