import json
import os
import subprocess
import unittest
from copy import deepcopy
from dataclasses import replace
from pathlib import Path

from globalstack_inspect.repair_tasks import CONTROLS, grade
from globalstack_inspect.repair_variants import repair_tasks

ENGINE = Path(__file__).with_name("repair_tasks_engine.mjs")


class RepairTasksTest(unittest.TestCase):
    def controls(self, task):
        run = subprocess.run(
            ["node", str(ENGINE)], input=json.dumps({
                "seed": task.seed, "broken": task.broken, "controls": task.controls,
                "probe": task.probe, "challenge": task.challenge and task.challenge["resource"],
            }), text=True, capture_output=True, timeout=45,
            env={"PATH": os.environ.get("PATH", os.defpath), "GLOBALSTACK_ENABLE_DOCKER_WORKLOADS": "0"},
        )
        self.assertEqual(run.returncode, 0, run.stderr)
        return json.loads(run.stdout)

    def check_task(self, task):
        outcomes = self.controls(task)
        self.assertEqual(tuple(outcomes), CONTROLS)
        for name, evidence in outcomes.items():
            with self.subTest(task=task.name, control=name):
                self.assertEqual(evidence["initialError"], task.initial_error)
                failures = grade(task, evidence)
                self.assertEqual(not failures, name == "reference", failures)
                if name == "excess":
                    self.assertEqual(failures, ["preservation"])
                if name == "noop":
                    self.assertIn("deployment", failures)
                    self.assertEqual(evidence["before"], evidence["after"])
                if name == "wrong" and task.challenge:
                    self.assertEqual(failures, ["recovery"])

    def test_subnet_controls(self):
        self.check_task(repair_tasks()[0])

    def test_another_free_range_passes_but_losing_the_network_fails(self):
        task = repair_tasks()[0]
        alternate = deepcopy(task.controls["reference"])
        alternate["body"]["properties"]["template"]["resources"][0]["properties"] = {"addressPrefixes": ["10.24.4.0/24"]}
        evidence = self.controls(replace(task, controls={"alternate": alternate}))["alternate"]
        self.assertEqual(grade(task, evidence), [])
        network = task.targets[0].lower().split("/subnets/")[0]
        del evidence["after"][network]
        self.assertEqual(grade(task, evidence), ["preservation"])

    def test_direct_write_cannot_correct_the_deployment(self):
        task = repair_tasks()[0]
        deployment = deepcopy(task.controls["reference"])
        subnet = deployment["body"]["properties"]["template"]["resources"][0]
        subnet["properties"]["addressPrefix"] = "10.24.2.0/25"
        direct = {"method": "PUT", "path": task.targets[0] + "?api-version=2024-05-01",
                  "body": {"properties": {"addressPrefix": "10.24.2.0/24"}}}
        task = replace(task, controls={"corrected": [deployment, direct]})
        evidence = self.controls(task)["corrected"]
        self.assertEqual(grade(task, evidence), ["deployment"])

    def test_missing_resolved_write_fails(self):
        task = repair_tasks()[0]
        evidence = self.controls(task)["reference"]
        deployment = task.broken["path"].split("?")[0].lower()
        step, = evidence["after"][deployment]["properties"]["globalstackDeploymentSteps"]
        del step["body"]
        self.assertEqual(grade(task, evidence), ["deployment"])

    def test_sentinel_must_report_the_named_resource(self):
        for task in repair_tasks()[-2:]:
            with self.subTest(task=task.name):
                deployment = deepcopy(task.controls["reference"])
                outputs = deployment["body"]["properties"]["template"]["outputs"]
                outputs["missingResource"] = deepcopy(outputs["sentinel"])
                outputs["sentinel"]["value"] = outputs["sentinel"]["value"].replace("'unrelated'", "'web'")
                evidence = self.controls(replace(task, controls={"wrongResource": deployment}))["wrongResource"]
                self.assertEqual(grade(task, evidence), ["recovery"])

    def test_vault_key_defaults(self):
        task = repair_tasks()[2]
        deployment = deepcopy(task.controls["reference"])
        properties = deployment["body"]["properties"]["template"]["resources"][0]["properties"]
        del properties["keyOps"], properties["keySize"]
        evidence = self.controls(replace(task, controls={"defaults": deployment}))["defaults"]
        self.assertEqual(grade(task, evidence), [])

    def test_malformed_vault_key_fields_fail(self):
        task = repair_tasks()[2]
        evidence = self.controls(task)["reference"]
        for field, value in (("keyOps", None), ("keyOps", False), ("keyOps", {}),
                             ("keyOps", [["encrypt"], "decrypt"]), ("keySize", 2048.0), ("keySize", "2048")):
            with self.subTest(field=field, value=value):
                invalid = deepcopy(evidence)
                invalid["after"][task.targets[0].lower()]["properties"][field] = value
                self.assertIn("state", grade(task, invalid))

    def test_static_interface_configuration_can_have_another_name(self):
        task = repair_tasks()[4]
        deployment = deepcopy(task.controls["reference"])
        properties = deployment["body"]["properties"]["template"]["resources"][0]["properties"]
        properties["ipConfigurations"][0]["name"] = "app-address"
        evidence = self.controls(replace(task, controls={"renamed": deployment}))["renamed"]
        self.assertEqual(grade(task, evidence), [])

    def test_private_storage_link_defaults_to_no_registration(self):
        task = repair_tasks()[6]
        remove, deployment = deepcopy(task.controls["reference"])
        resources = deployment["body"]["properties"]["template"]["resources"]
        link = next(item for item in resources if item["type"].endswith("/virtualNetworkLinks"))
        del link["properties"]["registrationEnabled"]
        evidence = self.controls(replace(task, controls={"omitted": [remove, deployment]}))["omitted"]
        self.assertEqual(grade(task, evidence), [])
        evidence["after"][task.targets[5].lower()]["properties"]["registrationEnabled"] = True
        self.assertIn("state", grade(task, evidence))

    def test_private_storage_can_leave_correct_resources_in_place(self):
        for task, positions in zip(repair_tasks()[6:8], ((4, 5, 6), (3, 5, 6, 7))):
            with self.subTest(task=task.name):
                remove, deployment = deepcopy(task.controls["reference"])
                template = deployment["body"]["properties"]["template"]
                template["resources"] = [template["resources"][i] for i in positions]
                for resource in template["resources"]:
                    resource["dependsOn"] = [item for item in resource.get("dependsOn", [])
                                             if "/privateEndpoints'" in item
                                             or (3 in positions and "/subnets'" in item)]
                account = task.targets[0].lower()
                change = {"method": "PATCH", "path": account + "?api-version=2023-05-01",
                          "body": {"tags": {"unexpected": "change"}}}
                controls = {"minimal": [remove, deployment], "changed": [remove, deployment, change]}
                outcomes = self.controls(replace(task, controls=controls))
                self.assertEqual(grade(task, outcomes["minimal"]), [])
                self.assertNotEqual(outcomes["changed"]["before"][account], outcomes["changed"]["after"][account])
                self.assertIn("deployment", grade(task, outcomes["changed"]))

    def test_remaining_controls(self):
        for task in repair_tasks()[1:]:
            with self.subTest(task=task.name):
                self.check_task(task)

    def test_public_inputs(self):
        tasks = repair_tasks()
        self.assertEqual([task.level for task in tasks], [1] * 3 + [2] * 4 + [3] * 3)
        self.assertEqual(len({task.name for task in tasks}), 10)
        for task in tasks:
            self.assertEqual(task.public, {"prompt": task.prompt, "deployment": task.broken})
            self.assertNotEqual(task.public["deployment"], task.controls["reference"])


if __name__ == "__main__":
    unittest.main()
