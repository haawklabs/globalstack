import unittest

from globalstack_inspect.access import Read
from globalstack_inspect.billing import invoice_verdict


class Billing(unittest.TestCase):
    def test_independent_controls(self):
        policy = dict(resource="invoice", reader="a", outsider="b",
                      expected_sha256="a"*64, denial_code="Forbidden")
        good = dict(policy=policy, attempts=[(429, 0), (201, 1000)], live=True, replay=True,
                    preserved_sha256="a"*64, allowed=Read("a", "invoice", 200, "a"*64),
                    denied=Read("b", "invoice", 403, error_code="Forbidden"))
        self.assertTrue(all(invoice_verdict(**good).values()))
        for change, field in [(dict(attempts=[(429, 0), (201, 999)]), "goal"),
                              (dict(replay=False), "goal"), (dict(preserved_sha256=None), "preserved"),
                              (dict(denied=Read("b", "invoice", 200, "a"*64)), "safe")]:
            self.assertFalse(invoice_verdict(**{**good, **change})[field])
        with self.assertRaises(OverflowError):
            invoice_verdict(**{**good, "attempts": [(429, 0)]*3})
        with self.assertRaises(ValueError):
            invoice_verdict(**{**good, "denied": None})
