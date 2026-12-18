import unittest

from globalstack_inspect.fleet import verify


def sample(index, start, end, **opts):
    return dict(dict(version=1, run="run", split="eval", total=2, start=0, shards=2,
                     index=index, uncertainty_ns=0, windows=[[f"eval-{index}", start, end]]), **opts)


class FleetTest(unittest.TestCase):
    def test_large_synthetic_fleet(self):
        rows = [sample(i, 1, 100, total=1000, shards=1000) for i in range(1000)]
        self.assertEqual(verify(rows)["guaranteed_peak_lower_bound"], 1000)

    def test_shrink_before_merging(self):
        a = sample(0, 1, 20)
        for start, error, peak in [(20, 0, 1), (19, 0, 2), (19, 1, 1), (15, 2, 2)]:
            b = sample(1, start, 30, uncertainty_ns=error)
            self.assertEqual(verify([a, b])["guaranteed_peak_lower_bound"], peak)
        result = verify([a, sample(1, 2, 8, uncertainty_ns=3)])
        self.assertEqual(result["uncertain_windows"], 1)

    def test_reject_incomplete_or_mixed_runs(self):
        a, b = sample(0, 2, 4), sample(1, 3, 8)
        for rows in ([], [a], [a, a], [a, dict(b, run="other")], [a, dict(b, uncertainty_ns=-1)],
                     [a, dict(b, windows=a["windows"])], [a, dict(b, windows=[])]):
            with self.assertRaises(ValueError):
                verify(rows)

    def test_target_requires_real_overlap_after_clock_adjustment(self):
        rows = [sample(0, 1, 10), sample(1, 9, 20)]
        self.assertEqual(verify(rows, min_peak=2)["guaranteed_peak_lower_bound"], 2)
        for invalid in (0, -1, True, 1.5, 3):
            with self.assertRaises(ValueError):
                verify(rows, min_peak=invalid)
        rows[1]["uncertainty_ns"] = 1
        with self.assertRaisesRegex(ValueError, "required peak 2"):
            verify(rows, min_peak=2)

    def test_thousand_sequential_samples_do_not_pass_a_thousand_target(self):
        rows = [sample(i, i, i+1, total=1000, shards=1000) for i in range(1000)]
        with self.assertRaisesRegex(ValueError, "lower bound 1$"):
            verify(rows, min_peak=1000)
