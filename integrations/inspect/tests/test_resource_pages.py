import unittest
import urllib.parse

from globalstack_inspect.grader import GraderClient, GraderError

ITEMS = [{"id": f"/subscriptions/s/resourceGroups/g{n}", "name": f"g{n}"} for n in range(5)]


def paged(counts=None, size=2):
    """A grader that serves ITEMS `size` at a time. `counts` replaces the count reported on each page."""
    calls = []

    async def send(method, path, body=None):
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(path).query)
        calls.append(query)
        start = next((i + 1 for i, item in enumerate(ITEMS) if item["id"] == query.get("after", [None])[0]), 0)
        value = ITEMS[start:start + size]
        last = start + len(value) >= len(ITEMS)
        count = counts[len(calls) - 1] if counts else len(ITEMS)
        return 200, {"count": count, "value": value, "nextAfter": None if last else value[-1]["id"]}

    return send, calls


class ResourcePagesTest(unittest.IsolatedAsyncioTestCase):
    async def test_pages_are_joined_and_filters_are_sent_on_each(self):
        send, calls = paged()
        self.assertEqual(await GraderClient(send).resources(type="Microsoft.Resources/resourceGroups", resourceGroup=""), ITEMS)
        self.assertEqual(len(calls), 3)
        self.assertTrue(all(call["type"] == ["Microsoft.Resources/resourceGroups"] and call["maxBytes"] == ["2097152"] and "resourceGroup" not in call for call in calls))
        self.assertEqual([call.get("after") for call in calls], [None, [ITEMS[1]["id"]], [ITEMS[3]["id"]]])

    async def test_a_list_that_changes_between_pages_is_not_returned(self):
        for counts in ([5, 6, 6], [5, 5, 4]):
            send, _ = paged(counts)
            with self.assertRaises(GraderError):
                await GraderClient(send).resources()

    async def test_pages_that_do_not_add_up_are_not_returned(self):
        send, _ = paged([7, 7, 7])
        with self.assertRaises(GraderError):
            await GraderClient(send).resources()

    async def test_pages_without_end_are_stopped_by_the_count(self):
        calls = []

        async def send(method, path, body=None):
            calls.append(path)
            return 200, {"count": 3, "value": [{"id": f"/x/{len(calls)}"}], "nextAfter": f"/x/{len(calls)}"}

        with self.assertRaises(GraderError):
            await GraderClient(send).resources()
        self.assertEqual(len(calls), 3)

        async def empty(method, path, body=None):
            return 200, {"count": 3, "value": [], "nextAfter": "/x/1"}

        with self.assertRaises(GraderError):
            await GraderClient(empty).resources()

    async def test_an_answer_without_paging_is_the_whole_list(self):
        async def send(method, path, body=None):
            return 200, {"count": 5, "value": ITEMS}

        self.assertEqual(await GraderClient(send).resources(), ITEMS)


if __name__ == "__main__":
    unittest.main()
