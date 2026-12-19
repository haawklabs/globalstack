from dataclasses import replace
import unittest

from globalstack_inspect.cohort import Batch, Cohort, Trial


class CohortTest(unittest.TestCase):
    def setUp(self):
        self.rows = tuple(Trial("storage-v1", i, "a" * 64) for i in range(4))
        self.batch = Batch("grader-v1", self.rows)
        self.cohort = Cohort.freeze("grader-v1", self.rows, development=[])
        self.pin = self.cohort.digest()

    def test_order_independent_pin_and_missing_evidence(self):
        reordered = Cohort.freeze("grader-v1", reversed(self.rows), development=[])
        self.assertEqual(reordered.digest(), self.pin)
        self.assertTrue(reordered.coverage(self.batch, self.batch, expected_digest=self.pin)["complete"])
        report = self.cohort.coverage(Batch("grader-v1", self.rows[:2]),
                                      Batch("grader-v1", self.rows[1:3]), expected_digest=self.pin)
        self.assertEqual(report, dict(selected=4, paired=1, local_only=1, azure_only=1,
                                      missing_both=1, complete=False))
        empty = Batch("grader-v1", ())
        self.assertEqual(self.cohort.coverage(empty, empty, expected_digest=self.pin)["missing_both"], 4)

    def test_drift(self):
        other = replace(self.rows[0], artifact_sha256="b" * 64)
        for batch in (Batch("grader-v2", self.rows), Batch("grader-v1", (other,)),
                      Batch("grader-v1", self.rows * 2)):
            with self.assertRaises(ValueError):
                self.cohort.coverage(self.batch, batch, expected_digest=self.pin)
        with self.assertRaises(ValueError):
            self.cohort.coverage(self.batch, self.batch, expected_digest="0" * 64)
        with self.assertRaises(ValueError):
            Cohort.freeze("grader-v1", self.rows, development=[other])

    def test_reject_invalid_selection(self):
        for rows in ([], self.rows * 2, [replace(self.rows[0], seed=True)],
                     [replace(self.rows[0], artifact_sha256="bad")]):
            with self.assertRaises(ValueError):
                Cohort.freeze("grader-v1", rows, development=[])
