import unittest

from globalstack_inspect.checks import check_resources
from globalstack_inspect.variants import storage_task


class VariantsTest(unittest.TestCase):
    def test_reference_and_split(self):
        task = storage_task(7, "train")
        self.assertEqual(task, storage_task(7, "train"))
        resources = []
        for expected, (_, path, body) in zip(task.expected, task.reference):
            resources.append(dict(body, id=path.split("?")[0], name=expected["name"], type=expected["type"]))
        resources[1]["provisioningState"] = "Creating"
        self.assertTrue(check_resources(task.expected, resources))
        resources[1]["provisioningState"] = "Succeeded"
        self.assertEqual(check_resources(task.expected, resources), [])
        self.assertTrue(check_resources(storage_task(8, "train").expected, resources))
        self.assertTrue(check_resources(storage_task(7, "eval").expected, resources))

    def test_names_and_inputs(self):
        names = set()
        for split in ("train", "eval"):
            for seed in range(100):
                account = storage_task(seed, split).expected[1]["name"]
                self.assertRegex(account, r"^[a-z0-9]{3,24}$")
                names.add(account)
        self.assertEqual(len(names), 200)
        for seed, split in ((-1, "eval"), (True, "train"), (0, "unknown")):
            with self.assertRaises(ValueError):
                storage_task(seed, split)
