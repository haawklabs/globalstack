import unittest
from dataclasses import replace

from globalstack_inspect.access import Read, private_read


class AccessTest(unittest.TestCase):
    def test_pair(self):
        policy = dict(resource="container/key", reader="reader", outsider="other",
                      expected_sha256="a" * 64, denial_code="AuthorizationFailure")
        ok = Read("reader", "container/key", 200, "a" * 64)
        denied = Read("other", "container/key", 403, error_code="AuthorizationFailure")
        self.assertTrue(private_read(ok, denied, **policy))
        self.assertNotIn(ok.sha256, repr(ok))
        for change in (dict(status=200), dict(status=404), dict(resource="other"),
                       dict(principal="reader"), dict(error_code="Unknown"), dict(sha256="a" * 64)):
            self.assertFalse(private_read(ok, replace(denied, **change), **policy))
        self.assertFalse(private_read(replace(ok, sha256="b" * 64), denied, **policy))
        with self.assertRaises(ValueError):
            private_read(ok, None, **policy)
        with self.assertRaises(ValueError):
            private_read(ok, denied, **{**policy, "outsider": "READER"})
