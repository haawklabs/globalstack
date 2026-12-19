import unittest
from collections import Counter

from globalstack_inspect.allocation import allocate
from globalstack_inspect.capacity import shard


class AllocationTest(unittest.TestCase):
    def test_uneven_budgets_cover_every_seed_once(self):
        hosts = [dict(host="a", slots=6), dict(host="b", slots=4)]
        plan = allocate(hosts, 17, 10, 50)
        self.assertEqual(plan, allocate(hosts[::-1], 17, 10, 50))
        seeds, used = [], Counter()
        for row in plan:
            used[row["host"]] += row["workers"]
            batch = shard(row["total"], row["index"], row["shards"], row["start"])
            self.assertGreaterEqual(len(batch), row["workers"])
            seeds.extend(batch)
        self.assertEqual(sorted(seeds), list(range(50, 67)))
        self.assertEqual(used, {"a": 6, "b": 4})

    def test_thousand_slot_plan_is_not_a_measurement(self):
        hosts = [dict(host=str(i), slots=10) for i in range(101)]
        plan = allocate(hosts, 1000, 1000)
        self.assertEqual(len(plan), 100)
        self.assertEqual(sum(row["workers"] for row in plan), 1000)

    def test_reject_invalid_and_duplicate_reservations(self):
        base = dict(host="a", slots=2)
        for rows, goal in [([], 1), ([base], 3), ([base, dict(host=" A ", slots=2)], 3),
                           ([base], True), ([dict(host="a", slots=True)], 1), ([base], 0)]:
            with self.assertRaises(ValueError):
                allocate(rows, 4, goal)
