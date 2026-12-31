import unittest
from datetime import datetime, timedelta, timezone

from globalstack_calls import assert_called, assert_called_in_order, assert_not_called, recorded_calls

ACCOUNT = "ordersdata.queue.core.windows.net"
ORDERS = {"source": "orders-func.azurewebsites.net", "target": f"{ACCOUNT}/orders"}
INVOICES = {**ORDERS, "target": f"{ACCOUNT}/invoices"}


class RecordedCalls(unittest.TestCase):
    def test_called(self):
        calls = assert_called({**ORDERS, "operation": "POST"})
        self.assertEqual([call["status"] for call in calls], [201])
        with self.assertRaisesRegex(AssertionError, "No finished call matches"):
            assert_called({**ORDERS, "operation": "DELETE"}, timeout=0.1)

    def test_called_in_order(self):
        self.assertEqual(len(assert_called_in_order([ORDERS, INVOICES])), 2)
        with self.assertRaisesRegex(AssertionError, "after:"):
            assert_called_in_order([INVOICES, ORDERS], timeout=0.1)

    def test_not_called(self):
        assert_not_called({**ORDERS, "since": datetime.now(timezone.utc)})
        start = {"since": recorded_calls(ORDERS)["value"][0]["time"]}
        assert_not_called({**ORDERS, **start, "operation": "DELETE"})
        with self.assertRaisesRegex(AssertionError, "found 1"):
            assert_not_called({**ORDERS, **start})
        with self.assertRaisesRegex(AssertionError, "in progress"):
            assert_not_called({**ORDERS, **start, "target": f"{ACCOUNT}/orders-poison"})
        with self.assertRaisesRegex(AssertionError, "Cannot tell[^$]*whole only from"):
            assert_not_called({**ORDERS, "operation": "DELETE", "since": datetime.now(timezone.utc) - timedelta(days=1)})

    def test_refused_filters(self):
        with self.assertRaisesRegex(RuntimeError, "Unknown filter 'queue'"):
            recorded_calls({"queue": "orders"})
        with self.assertRaises(TypeError):
            recorded_calls({"target": None})
        with self.assertRaisesRegex(TypeError, "Give 'since'"):
            assert_not_called(ORDERS)
        with self.assertRaisesRegex(RuntimeError, "does not answer at .*GLOBALSTACK_ENDPOINT"):
            recorded_calls(endpoint="http://127.0.0.1:1")


if __name__ == "__main__":
    unittest.main()
