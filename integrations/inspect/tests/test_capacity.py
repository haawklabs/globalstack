import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from globalstack_inspect.capacity import CLAIM_WORKSPACE, Capacity, admission, peak_overlap, shard


class CapacityTests(unittest.TestCase):
    host = Capacity(4096, 2048 * 1024**3, 65536)

    def test_large_and_small_workers(self):
        self.assertEqual(admission(self.host, 1000, 1000)[0], 1000)
        self.assertEqual(admission(self.host, 1000, 10, 4)[0], 4)
        self.assertEqual(admission(self.host, 1000, 3)[0], 3)
        for key, value in dict(cpus=4, memory=4 * 1024**3, descriptors=96, processes=32).items():
            self.assertEqual(admission(self.host._replace(**{key: value}), 1000, 1000)[0], 2)

    def test_no_unsafe_fallback(self):
        for key, value in dict(cpus=1.5, memory=2 * 1024**3, descriptors=70, processes=3).items():
            with self.assertRaises(ValueError):
                admission(self.host._replace(**{key: value}), 100, 5)
        with self.assertRaises(ValueError):
            admission(self.host, 1000, 0)

    def test_shards_cover_each_seed_exactly_once(self):
        ids = [i for index in range(37) for i in shard(1000, index, 37, start=31)]
        self.assertEqual(sorted(ids), list(range(31, 1031)))
        for args in [(0, 0, 1), (4, 1, 1), (4, 0, 0), (4, 0, 5), (2, 0, 1, 2**64-1)]:
            with self.assertRaises(ValueError):
                shard(*args)

    def test_shared_and_stale_workspaces_are_refused(self):
        def claim(folder):
            script = CLAIM_WORKSPACE.replace("'/workspace'", repr(folder))
            return subprocess.run([sys.executable, "-I", "-c", script], capture_output=True).returncode

        with tempfile.TemporaryDirectory() as first, tempfile.TemporaryDirectory() as second:
            self.assertEqual(claim(first), 0)
            self.assertNotEqual(claim(first), 0)
            state = Path(second) / "terraform.tfstate"
            state.write_text("stale")
            self.assertNotEqual(claim(second), 0)
            state.unlink()
            for name in ('terraform.tfstate.backup', 'old.tfvars', 'saved.plan', '.env', 'main.tf', 'state.json'):
                item = Path(second) / name
                item.write_text("stale")
                self.assertNotEqual(claim(second), 0, name)
                item.unlink()
            self.assertEqual(claim(second), 0)

    def test_overlap_counts_active_samples_only(self):
        self.assertEqual(peak_overlap(range(1000), ((i, i, 1000+i) for i in range(1000))), 1000)
        self.assertEqual(peak_overlap(range(3), [(2, 4, 7), (0, 0, 3), (1, 3, 4)]), 1)
        self.assertEqual(peak_overlap(range(3), [(2, 4, 7), (0, 0, 5), (1, 3, 4)]), 2)

    def test_incomplete_or_bad_windows(self):
        for rows in ([], [(0, 1, 2)] * 2, [(1, 1, 2)], [(0, None, 2)], [(0, 2, 2)]):
            with self.assertRaises(ValueError):
                peak_overlap([0], rows)
