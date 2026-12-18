import unittest
from unittest.mock import AsyncMock

from globalstack_inspect.restore import restore_for_task


class RestoreTest(unittest.IsolatedAsyncioTestCase):
    async def test_missing_coverage(self):
        client = AsyncMock()
        for required in (set(), {"blob", "directory"}, {"telemetry"}, {"running-container"}):
            with self.assertRaises(ValueError):
                await restore_for_task(client, "seed", required)
        client.restore_snapshot.assert_not_called()

    async def test_restore_receipt(self):
        client = AsyncMock()
        receipt = dict(restored="seed", complete=True, notReset=[], interruptedRequests=0,
                       warnings=[], notCaptured=["directory objects"])
        client.restore_snapshot.return_value = receipt
        self.assertEqual(await restore_for_task(client, "seed", {"resources", "blob"}), receipt)
        for key, value in (("warnings", ["skipped state"]), ("warnings", None),
                           ("notCaptured", [None]), ("interruptedRequests", False),
                           ("complete", False), ("notReset", ["external"]),
                           ("restored", "other"), ("interruptedRequests", 1)):
            client.restore_snapshot.return_value = {**receipt, key: value}
            with self.assertRaises(RuntimeError):
                await restore_for_task(client, "seed", {"blob"})

    async def test_missing_warning_field_is_not_a_clean_receipt(self):
        client = AsyncMock()
        client.restore_snapshot.return_value = dict(
            restored="seed", complete=True, notReset=[], interruptedRequests=0, notCaptured=[])
        with self.assertRaisesRegex(RuntimeError, "discard this worker"):
            await restore_for_task(client, "seed", {"blob"})

    async def test_search_requires_explicit_support(self):
        client = AsyncMock()
        receipt = dict(restored="seed", complete=True, notReset=[], interruptedRequests=0,
                       warnings=[], notCaptured=["indexers"])
        client.restore_snapshot.return_value = receipt
        with self.assertRaises(RuntimeError):
            await restore_for_task(client, "seed", {"search-indexes"})
        receipt["captured"] = ["search-indexes"]
        await restore_for_task(client, "seed", {"search-indexes"})
        with self.assertRaises(RuntimeError):
            await restore_for_task(client, "seed", {"search-indexes", "digital-twins-graph"})
        receipt["captured"].append("digital-twins-graph")
        await restore_for_task(client, "seed", {"search-indexes", "digital-twins-graph"})
