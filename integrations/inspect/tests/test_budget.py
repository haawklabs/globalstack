import unittest

from globalstack_inspect.budget import Budget, Meter


class BudgetTest(unittest.TestCase):
    def test_limits_and_atomicity(self):
        ledger = Budget({"read": Meter(2, 5), "free": Meter(0, 1)}, max_cost=6, max_ms=20)
        ledger.record("read", 3, elapsed_ms=20)
        before = ledger.summary()
        self.assertEqual(before["cost"], 6)
        for name, amount, ms in (("read", 1, 0), ("free", 2, 0), ("free", 1, 1)):
            with self.assertRaises(OverflowError):
                ledger.record(name, amount, elapsed_ms=ms)
        for name, amount, ms in (("other", 0, 0), ("read", -1, 0), ("free", True, 0), ("free", 0, -1)):
            with self.assertRaises(ValueError):
                ledger.record(name, amount, elapsed_ms=ms)
        self.assertEqual(before, ledger.summary())
        ledger.record("free", 1, elapsed_ms=0)
        self.assertEqual(before["usage"]["free"], 0)
        self.assertEqual(ledger.summary()["usage"]["free"], 1)
