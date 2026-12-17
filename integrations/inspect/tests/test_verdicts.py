import unittest

from globalstack_inspect.verdicts import Verdict, compare


def trial(seed, outcome="pass", digest="a"):
    return Verdict("storage-v1", seed, digest * 64, outcome)


class ComparisonTest(unittest.TestCase):
    def test_denominators(self):
        local = [trial(1), trial(2, "fail"), trial(3), trial(4, "unsupported"), trial(5, "fail"), trial(6)]
        cloud = [trial(1, "fail"), trial(2), trial(3), trial(4, "error"), trial(5, "fail"), trial(6, digest="b")]
        result = compare(local, reversed(cloud))
        self.assertEqual(result["conclusive"], 4)
        self.assertEqual(result["pairs_local_then_azure"]["unsupported/error"], 1)
        for field in ("false_passes", "false_rejections", "inconclusive", "local_only", "azure_only"):
            self.assertEqual(result[field], 1)
        self.assertEqual(result["false_pass_rate"], 0.5)
        self.assertEqual(result["false_rejection_rate"], 0.5)
        result = compare([trial(1), trial(2)], [trial(1), trial(2, "fail")])
        self.assertEqual(result["false_pass_rate"], 1)
        self.assertEqual(result["azure_failure_given_local_pass"], 0.5)
        self.assertIsNone(compare([trial(1)], [trial(1)])["false_pass_rate"])

    def test_invalid_evidence(self):
        for rows in ([], [trial(0)] * 2, [trial(True)], [trial(1, "skip")], [trial(0, digest="z")]):
            with self.assertRaises(ValueError):
                compare(rows, [trial(1)])
