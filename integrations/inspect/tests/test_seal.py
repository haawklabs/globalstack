import hashlib
import unittest
import urllib.parse

from globalstack_inspect.grader import GraderClient, GraderError, canonical_json, entry_hash, genesis_hash

CHAIN = "chain-1"
ITEMS = [{"id": f"/subscriptions/s/resourceGroups/g{n}", "tags": {"note": "café 😀", "10": "b", "size": 1.5}} for n in range(5)]
STATE_HASH = hashlib.sha256(canonical_json(ITEMS).encode("utf-8")).hexdigest()
REQUEST = [
    {"seq": 1, "time": "t1", "phase": "arrival", "listener": "arm", "method": "PUT", "path": "/x", "principal": None},
    {"seq": 2, "time": "t2", "phase": "completion", "arrival": 1, "listener": "arm", "status": 201, "durationMs": 1, "operation": None, "resourceId": None},
]
SEAL = {"seq": 3, "time": "t3", "phase": "seal", "listener": "grader", "stateHash": STATE_HASH, "resources": 5, "drained": True, "cut": 0, "refused": 0}


def sealed(entries=(*REQUEST, SEAL), items=ITEMS, **receipt):
    """A sealed grader that serves two resources or two entries at a time. `receipt` replaces fields of the receipt."""
    chained, previous, calls = [], genesis_hash(CHAIN), []
    for entry in entries:
        previous = entry_hash(previous, entry)
        chained.append({**entry, "hash": previous})
    answer = {"sealed": "t3", "chainId": CHAIN, "head": previous, "count": len(chained), "stateHash": STATE_HASH, **receipt}

    async def send(method, path, body=None):
        calls.append((method, path))
        url = urllib.parse.urlsplit(path)
        start = int(urllib.parse.parse_qs(url.query).get("after", ["0"])[0])
        if url.path == "/grader/v1/seal":
            return 200, answer
        rows = {"/grader/v1/seal/resources": items, "/grader/v1/seal/activity": chained, "/grader/v1/activity": chained}[url.path]
        value, after = rows[start:start + 2], start + 2 if start + 2 < len(rows) else None
        if url.path.endswith("/resources"):
            return 200, {"count": len(rows), "value": value, "nextAfter": after}
        return 200, {"chainId": CHAIN, "genesis": genesis_hash(CHAIN), "head": previous, "count": len(rows), "dropped": 0, "lastDroppedHash": None,
                     "previousHash": chained[start - 1]["hash"] if start else genesis_hash(CHAIN), "entries": value, "nextAfter": after, "resetFrom": None}

    return GraderClient(send), calls


class SealTest(unittest.IsolatedAsyncioTestCase):
    async def test_seal_sends_the_drain_time_only_when_given(self):
        client, calls = sealed()
        self.assertEqual((await client.seal())["stateHash"], STATE_HASH)
        await client.seal(drain_ms=0)
        self.assertEqual(calls, [("POST", "/grader/v1/seal"), ("POST", "/grader/v1/seal?drainMs=0")])

    async def test_sealed_resources_are_the_pages_that_hash_to_the_receipt(self):
        client, calls = sealed()
        self.assertEqual(await client.sealed_resources(), ITEMS)
        self.assertEqual(len([path for _, path in calls if path.startswith("/grader/v1/seal/resources?")]), 3)
        for client, _ in (sealed(items=ITEMS[:4]), sealed(items=[*ITEMS[:4], {**ITEMS[4], "tags": {}}]), sealed(stateHash="0" * 64)):
            with self.assertRaisesRegex(GraderError, "stateHash"):
                await client.sealed_resources()

    async def test_sealed_activity_ends_at_the_seal_of_the_receipt(self):
        client, _ = sealed()
        activity = await client.sealed_activity()
        self.assertEqual([activity.chain.ok, len(activity.pages), len(activity.entries), len(activity.requests), activity.open], [True, 2, 3, 1, 0])
        self.assertEqual(activity.entries[-1]["stateHash"], STATE_HASH)
        late = {**REQUEST[0], "seq": 4}
        for client, _ in (sealed(REQUEST), sealed([*REQUEST, SEAL, late]), sealed([*REQUEST, {**SEAL, "stateHash": "0" * 64}]),
                          sealed(head="0" * 64), sealed(count=2), sealed(chainId="chain-2")):
            activity = await client.sealed_activity()
            self.assertEqual([activity.chain.ok, activity.chain.reason, activity.entries, activity.requests],
                             [False, "the last entry is not the seal the receipt describes", [], []])

    async def test_the_live_log_of_a_sealed_instance_verifies(self):
        activity = await sealed()[0].activity()
        self.assertEqual([activity.chain.ok, len(activity.requests)], [True, 1])


if __name__ == "__main__":
    unittest.main()
