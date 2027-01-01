import re
import unittest
from pathlib import Path

from run_inspect import part_of

WORKFLOW = Path(__file__).resolve().parents[3] / ".github" / "workflows" / "ci.yml"


class RunPartsTest(unittest.TestCase):
    def test_every_test_is_in_exactly_one_part(self):
        tests = [f"test_{number}" for number in range(100)]
        for count in (1, 3, 7):
            # Each machine may find the tests in another order.
            parts = [part_of(tests[index:] + tests[:index], f"{index}/{count}") for index in range(count)]
            self.assertEqual(sorted(sum(parts, [])), sorted(tests))
            self.assertLessEqual(max(map(len, parts)) - min(map(len, parts)), 1)

    def test_a_part_that_does_not_exist_is_refused(self):
        for part in ("-1/3", "3/3"):
            with self.assertRaises(ValueError):
                part_of(["test"], part)

    def test_each_job_of_the_workflow_runs_its_own_part(self):
        job = re.search(r"^  inspect:\n(?:(?:    .*)?\n)+", WORKFLOW.read_text("utf-8"), re.MULTILINE).group()
        scorer, afterstate = job.split("      - name: Check Table reset and restore with Afterstate\n")
        self.assertTrue(afterstate.startswith("        if: matrix.part == 1\n"))
        self.assertNotRegex(scorer + afterstate.partition("\n")[2], r"(?m)^ +(- )?(if|continue-on-error) *:")
        self.assertIn("        part: [1, 2, 3]\n", job)
        step = [line.strip() for line in scorer[scorer.index("- name: Run the scorer"):].splitlines() if not line.strip().startswith("#")]
        self.assertEqual(step[1:4], ["env:", "PART: ${{ strategy.job-index }}/${{ strategy.job-total }}", "run: |"])
        self.assertEqual(sum("PART" in line for line in step), 2, step)
        self.assertEqual(step[-1], '"$python" -B tests/run_inspect.py --part "$PART"')


if __name__ == "__main__":
    unittest.main()
