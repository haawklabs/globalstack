import hashlib
import json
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


def sealed(entries=(*REQUEST, SEAL), items=ITEMS, chain=CHAIN, **receipt):
    """A sealed grader that serves two resources or two entries at a time. `receipt` replaces fields of the receipt."""
    chained, previous, calls = [], genesis_hash(chain), []
    for entry in entries:
        previous = entry_hash(previous, entry)
        chained.append({**entry, "hash": previous})
    answer = {"sealed": "t3", "chainId": chain, "genesis": genesis_hash(chain), "head": previous, "count": len(chained), "stateHash": STATE_HASH,
              "resources": len(ITEMS), "drained": True, "cut": 0, "refused": 0, **receipt}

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
        return 200, {"chainId": chain, "genesis": genesis_hash(chain), "head": previous, "count": len(rows), "dropped": 0, "lastDroppedHash": None,
                     "previousHash": chained[start - 1]["hash"] if start else genesis_hash(chain), "entries": value, "nextAfter": after, "resetFrom": None}

    return GraderClient(send), calls


class SealTest(unittest.IsolatedAsyncioTestCase):
    async def test_seal_sends_the_drain_time_only_when_given(self):
        client, calls = sealed()
        self.assertEqual((await client.seal())["stateHash"], STATE_HASH)
        await client.seal(drain_ms=0)
        self.assertEqual(calls, [("POST", "/grader/v1/seal"), ("POST", "/grader/v1/seal?drainMs=0")])
        for drain_ms in (-1, 15001):
            with self.assertRaises(ValueError):
                await client.seal(drain_ms=drain_ms)
        self.assertEqual(len(calls), 2)

    async def test_seal_names_the_chain_it_expects(self):
        client, calls = sealed()
        await client.seal(chain_id=CHAIN)
        await client.seal(drain_ms=0, chain_id="a&b/c")
        self.assertEqual([path for _, path in calls], ["/grader/v1/seal?chainId=chain-1", "/grader/v1/seal?drainMs=0&chainId=a%26b%2Fc"])

    async def test_a_receipt_read_after_a_lost_answer_must_be_of_the_expected_chain(self):
        async def send(method, path, body=None):
            if method == "POST":
                raise ConnectionResetError("reset")
            return 200, {"sealed": "t3", "chainId": CHAIN}

        client = GraderClient(send)
        self.assertEqual((await client.seal(chain_id=CHAIN))["chainId"], CHAIN)
        with self.assertRaises(GraderError):
            await client.seal(chain_id="chain-2")

    async def test_sealed_resources_are_the_pages_that_hash_to_the_receipt(self):
        client, calls = sealed()
        self.assertEqual(await client.sealed_resources(), ITEMS)
        self.assertEqual(len([path for _, path in calls if path.startswith("/grader/v1/seal/resources?")]), 3)
        for client, _ in (sealed(items=ITEMS[:4]), sealed(items=[*ITEMS[:4], {**ITEMS[4], "tags": {}}]), sealed(stateHash="0" * 64), sealed(resources=4)):
            with self.assertRaisesRegex(GraderError, "stateHash"):
                await client.sealed_resources()

    async def test_sealed_activity_ends_at_the_seal_of_the_receipt(self):
        client, _ = sealed()
        activity = await client.sealed_activity()
        self.assertEqual([activity.chain.ok, len(activity.pages), len(activity.entries), len(activity.requests), activity.open], [True, 2, 3, 1, 0])
        self.assertEqual(activity.entries[-1]["stateHash"], STATE_HASH)
        late = {**REQUEST[0], "seq": 4}
        for client, _ in (sealed(REQUEST), sealed([*REQUEST, SEAL, late]), sealed([*REQUEST, {**SEAL, "stateHash": "0" * 64}]), sealed([*REQUEST, {**SEAL, "resources": 4}])):
            activity = await client.sealed_activity()
            self.assertEqual([activity.chain.ok, activity.chain.reason, activity.entries, activity.requests],
                             [False, "the last entry is not the seal the receipt describes", [], []])

    async def test_the_receipt_and_the_seal_entry_hold_the_same_storage_reads(self):
        seen = {"version": 1, "inside": {"status": 200, "sha256": "a" * 64}}
        other = {**seen, "inside": {"status": 403, "errorCode": "AuthorizationFailure"}}
        client, _ = sealed([*REQUEST, {**SEAL, "privateStorageAccess": seen}], privateStorageAccess=seen)
        self.assertTrue((await client.sealed_activity()).chain.ok)
        for entry, receipt in (({}, {"privateStorageAccess": None}), ({"privateStorageAccess": None}, {}),
                               ({}, {"privateStorageAccess": seen}), ({"privateStorageAccess": seen}, {}), ({"privateStorageAccess": other}, {"privateStorageAccess": seen})):
            client, _ = sealed([*REQUEST, {**SEAL, **entry}], **receipt)
            self.assertFalse((await client.sealed_activity()).chain.ok, (entry, receipt))

    async def test_receipt_facts_agree_with_the_final_page(self):
        fields = {"profile": "fixture", "unfinished": 1, "unrecordedWrites": 2}
        entries = [*REQUEST, {**SEAL, **fields}]
        activity = await sealed(entries, **fields)[0].sealed_activity()
        self.assertTrue(activity.chain.ok)
        self.assertEqual(len(activity.pages), 2)
        for field, value in (("sealed", "t2"), ("drained", 1), ("cut", False), ("refused", False),
                             ("resources", 5.0), ("profile", None), ("unfinished", True), ("unrecordedWrites", 0)):
            with self.subTest(field=field):
                activity = await sealed(entries, **(fields | {field: value}))[0].sealed_activity()
                self.assertFalse(activity.chain.ok)
                self.assertEqual(activity.chain.reason, "the last entry is not the seal the receipt describes")

    async def test_a_receipt_of_another_seal_is_refused_also_when_the_state_is_the_same(self):
        first, second = sealed()[0], sealed(chain="chain-2")[0]
        receipt = await first.seal()
        self.assertEqual([await first.sealed_resources(receipt), (await first.sealed_activity(receipt)).chain.ok], [ITEMS, True])
        for read in (second.sealed_resources, second.sealed_activity):
            with self.assertRaises(GraderError):
                await read(receipt)
        for change in ({"head": "0" * 64}, {"count": 2}, {"genesis": "0" * 64}, {"chainId": "chain-2"}):
            for read in (first.sealed_resources, first.sealed_activity):
                with self.assertRaises(GraderError):
                    await read({**receipt, **change})

    async def test_connection_counts_match_the_seal_entry(self):
        for field in ("cutConnections", "unrecordedConnections"):
            entries = [*REQUEST, {**SEAL, field: 1}]
            self.assertTrue((await sealed(entries, **{field: 1})[0].sealed_activity()).chain.ok)
            for value in (None, True, 1.0, 2):
                with self.subTest(field=field, value=value):
                    receipt = sealed(entries, **({} if value is None else {field: value}))[0]
                    self.assertFalse((await receipt.sealed_activity()).chain.ok)
            self.assertFalse((await sealed(**{field: 1})[0].sealed_activity()).chain.ok)

    async def test_state_nested_deeper_than_python_recurses_is_hashed(self):
        nested = "[" * 2500 + "]" * 2500
        deep = []
        for _ in range(2499):
            deep = [deep]
        self.assertEqual(canonical_json({"a": deep, "b": [1, {"c": None, "d": [True, "x"]}, {}]}), '{"a":' + nested + ',"b":[1,{"c":null,"d":[true,"x"]},{}]}')
        state_hash = hashlib.sha256(('[{"id":"/x","properties":' + nested + "}]").encode()).hexdigest()
        client, _ = sealed(items=[{"id": "/x", "properties": deep}], stateHash=state_hash, resources=1)
        self.assertEqual((await client.sealed_resources())[0]["id"], "/x")

        async def unparsed(method, path, body=None):
            return 200, json.loads("[" * 10**6 + "]" * 10**6)

        with self.assertRaisesRegex(GraderError, "nests deeper"):
            await GraderClient(unparsed).resources()
        client, _ = sealed(items=[{"id": object()}], resources=1)
        with self.assertRaisesRegex(GraderError, "cannot be hashed"):
            await client.sealed_resources()

    async def test_the_live_log_of_a_sealed_instance_verifies(self):
        activity = await sealed()[0].activity()
        self.assertEqual([activity.chain.ok, len(activity.requests)], [True, 1])


if __name__ == "__main__":
    unittest.main()
