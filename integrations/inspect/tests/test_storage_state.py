"""Negative control for the stored state used by training tasks."""

import unittest

from globalstack_inspect.checks import SUBSCRIPTION_ID, check_resources


class StorageStateTest(unittest.TestCase):
    def test_only_a_finished_account_in_the_requested_group_passes(self):
        resource_type = "Microsoft.Storage/storageAccounts"
        expected = [{"name": "orders", "type": resource_type, "resourceGroup": "app",
                     "properties": {"provisioningState": "Succeeded"}}]
        for group, state in (("app", "Creating"), ("app", "Failed"), ("other", "Succeeded"), ("app", "Succeeded")):
            with self.subTest(group=group, state=state):
                account = {
                    "id": f"/subscriptions/{SUBSCRIPTION_ID}/resourceGroups/{group}/providers/{resource_type}/orders",
                    "type": resource_type, "name": "orders", "provisioningState": state,
                }
                errors = check_resources(expected, [account])
                self.assertEqual(not errors, group == "app" and state == "Succeeded")
