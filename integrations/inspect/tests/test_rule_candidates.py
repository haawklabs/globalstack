import unittest

from globalstack_inspect.rule_candidates import FIELDS, candidate


class Candidates(unittest.TestCase):
    def test_literal(self):
        initial = dict.fromkeys(FIELDS, "*")
        edit = dict(field="destinationAddressPrefix", value="10.31.0.0/16", action="save")
        live, saved = candidate(initial, edit)
        self.assertEqual(live, saved)
        self.assertEqual(saved["destinationAddressPrefix"], edit["value"])
        self.assertEqual(initial["destinationAddressPrefix"], "*")
        live, saved = candidate(initial, dict(edit, field="priority", value="99", action="override"))
        self.assertEqual(live["priority"], 99)
        self.assertEqual(saved, initial)
        for change in (dict(field="type"), dict(action="delete"), dict(extra=True),
                       dict(value=" [parameters('x')]"), dict(value="a\nb"), dict(value=True),
                       dict(field="priority", value="1.0")):
            with self.assertRaises(ValueError):
                candidate(initial, {**edit, **change})
