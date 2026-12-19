import unittest

from globalstack_inspect.terraform import convergence


class PlanTest(unittest.TestCase):
    def test_verdicts(self):
        change = dict(actions=["no-op"], after="private-value")
        plan = dict(format_version="1.2", complete=True, errored=False,
                    resource_changes=[dict(mode="managed", change=change)])
        self.assertEqual(convergence(plan), {"verdict": "clean"})
        self.assertEqual(convergence(dict(plan, complete=False))["verdict"], "incomplete")
        self.assertEqual(convergence(dict(plan, errored=True))["verdict"], "error")
        self.assertEqual(convergence(dict(plan, deferred_changes=[{}]))["deferred"], 1)
        self.assertEqual(convergence(dict(plan, output_changes={"x": {"actions": ["update"]}}))["outputs"], 1)
        for bad in (None, {}, dict(plan, resource_changes=[]), dict(plan, resource_changes=[{}])):
            with self.assertRaises(ValueError):
                convergence(bad)
        for ops in (["create", "delete"], ["delete", "create"]):
            change["actions"] = ops
            self.assertEqual(convergence(plan), {"verdict": "changed", "replacements": 1})
        change["actions"] = ["update"]
        self.assertEqual(convergence(plan), {"verdict": "changed", "changes": 1})
