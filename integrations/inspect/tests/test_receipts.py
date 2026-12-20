import hashlib
import unittest

from globalstack_inspect.receipts import verify_writes


class Receipts(unittest.TestCase):
    def test_receipts(self):
        plan = b'[{"id":"a","body":{}},{"id":"b","body":{}}]'
        digest = hashlib.sha256(plan).hexdigest()
        a = dict(case="a", date="Sun, 20 Dec 2026 13:38:17 GMT", method="PUT", status=400,
                 request_sha256=hashlib.sha256(b"{}").hexdigest(), response_sha256="a"*64, id_sha256="b"*64)
        b = dict(a, case="b", id_sha256="c"*64)
        self.assertEqual(verify_writes(plan, digest, [b, a]), 2)
        for rows in ([a], [a, a], [a, dict(b, id_sha256=a["id_sha256"])],
                     [a, dict(b, request_sha256="d"*64)], [a, dict(b, date="")],
                     [a, dict(b, response_sha256="")], [a, dict(b, method="GET")]):
            with self.assertRaises(ValueError):
                verify_writes(plan, digest, rows)
        with self.assertRaises(ValueError):
            verify_writes(plan+b" ", digest, [a, b])
