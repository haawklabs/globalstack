import json
import unittest

from check_trace import validate


class TraceTest(unittest.TestCase):
    def setUp(self):
        self.rows = [
            dict(worker=1, seed=1, episode_ms=20, reset_ms=2),
            dict(worker=0, seed=0, episode_ms=10, reset_ms=1),
            dict(worker=1, episodes=1, handles=40, rss_bytes=2**20),
            dict(worker=0, episodes=1, handles=40, rss_bytes=2**20),
            dict(distinct=2, episodes=2, workers=2, trace=True, adaptive=True, defer_identity=True),
        ]

    def check(self):
        return validate(map(json.dumps, self.rows), 2, 2, 20, 40, 1)

    def test_per_worker(self):
        self.assertEqual(self.check(), [10, 20])

    def test_incomplete(self):
        for i in (2, 4):
            row = self.rows.pop(i)
            with self.assertRaises(ValueError):
                self.check()
            self.rows.insert(i, row)

    def test_rejects_bad_data_and_regressions(self):
        for index, key, value in [(0, "seed", 0), (0, "episode_ms", 21), (1, "reset_ms", -1),
                                  (0, "episode_ms", float("nan")), (2, "handles", 41),
                                  (3, "rss_bytes", 2**20 + 1), (4, "adaptive", False)]:
            with self.subTest(key=key):
                previous = self.rows[index][key]
                self.rows[index][key] = value
                with self.assertRaises(ValueError):
                    self.check()
                self.rows[index][key] = previous
