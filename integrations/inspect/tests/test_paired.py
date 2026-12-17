import unittest

from globalstack_inspect.cohort import Cohort, Trial
from globalstack_inspect.paired import Results, assess
from globalstack_inspect.verdicts import Verdict


class AgreementTests(unittest.TestCase):
    def setUp(self):
        self.trials = [Trial("repair-v1", i, str(i) * 64) for i in range(2)]
        self.cohort = Cohort.freeze("v1", self.trials, development=[])

    def batch(self, outcomes, revision="v1"):
        return Results(revision, tuple(Verdict(**vars(t), outcome=o)
                                       for t, o in zip(self.trials, outcomes)))

    def check(self, left, right=("pass", "fail")):
        return assess(self.cohort, self.batch(left), self.batch(right),
                      expected_digest=self.cohort.digest())

    def test_accept_balanced_agreement(self):
        self.assertTrue(self.check(["pass", "fail"])["accepted"])

    def test_detect_both_directions(self):
        report = self.check(["fail", "pass"])
        self.assertFalse(report["accepted"])
        for key in ("false_passes", "false_rejections"):
            self.assertEqual(report["agreement"][key], 1)

    def test_missing_on_both_sides(self):
        result = self.check(["pass"], ["pass"])
        self.assertFalse(result["accepted"])
        self.assertEqual(result["coverage"]["missing_both"], 1)
        self.assertIsNone(result["agreement"])

    def test_reject_one_sided_or_inconclusive_evidence(self):
        for value in ("pass", "fail", "unsupported", "error"):
            self.assertFalse(self.check([value] * 2, [value] * 2)["accepted"])
        self.assertFalse(self.check(["pass", "error"])["accepted"])

    def test_wrong_revision_and_pin(self):
        rows = self.batch(["pass", "fail"])
        for other, pin in [(self.batch([], "v2"), self.cohort.digest()), (rows, "changed")]:
            with self.assertRaises(ValueError):
                assess(self.cohort, rows, other, expected_digest=pin)
