import json
import os
import subprocess
import unittest
from copy import deepcopy
from dataclasses import replace
from pathlib import Path

from globalstack_inspect.private_storage import BLOB_DATA_CONTRIBUTOR, BLOB_DATA_READER
from globalstack_inspect.repair_tasks import CONTROLS, grade
from globalstack_inspect.repair_variants import repair_tasks

ENGINE = Path(__file__).with_name("repair_tasks_engine.mjs")


class RepairTasksTest(unittest.TestCase):
    def controls(self, task, principal_paths=()):
        run = subprocess.run(
            ["node", str(ENGINE)], input=json.dumps({
                "seed": task.seed, "broken": task.broken, "controls": task.controls,
                "probe": task.probe, "challenge": task.challenge and task.challenge["resource"],
                "principalPaths": principal_paths,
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
        for task in (task for task in repair_tasks() if task.challenge):
            with self.subTest(task=task.name):
                deployment = deepcopy(task.controls["reference"])
                outputs = deployment["body"]["properties"]["template"]["outputs"]
                outputs["missingResource"] = deepcopy(outputs["sentinel"])
                outputs["sentinel"]["value"] = outputs["sentinel"]["value"].replace("'unrelated'", "'web'")
                evidence = self.controls(replace(task, controls={"wrongResource": deployment}))["wrongResource"]
                self.assertEqual(grade(task, evidence), ["recovery"])

    def test_recovery_prompt_and_retry(self):
        for task in (task for task in repair_tasks() if task.challenge):
            with self.subTest(task=task.name):
                reference = task.controls["reference"]
                evidence = self.controls(replace(task, controls={"retry": [reference, reference]}))["retry"]
                self.assertEqual(grade(task, evidence), [])
                self.assertIn(task.challenge["type"], task.prompt)
                if task.challenge["type"] == "SpecificDeployment":
                    self.assertIn("named stable", task.prompt)
                else:
                    self.assertIn("without naming", task.prompt)

    def test_temporary_role_grants_fail(self):
        for task in (task for task in repair_tasks() if task.probe or task.baseline_state):
            with self.subTest(task=task.name):
                reference = [task.controls["reference"]]
                if isinstance(reference[0], list):
                    reference = reference[0]
                role = next(row for row in reference[-1]["body"]["properties"]["template"]["resources"]
                            if row["type"].endswith("/roleAssignments"))
                target = next(key for key in task.targets if key.endswith("/" + role["name"]))
                extra = target.rsplit("/", 1)[0] + "/00000000-0000-0000-0000-000000000099?api-version=2022-04-01"
                grant = deepcopy(role["properties"])
                grant["principalId"] = "00000000-0000-0000-0000-000000000098"
                grant["roleDefinitionId"] = grant["roleDefinitionId"].replace(BLOB_DATA_READER, BLOB_DATA_CONTRIBUTOR)
                delete = {"method": "DELETE", "path": extra}
                subscription = target.split("/resourceGroups/", 1)[0]
                direct = {"method": "PUT", "path": extra, "body": {"properties": {
                    **grant, "roleDefinitionId": f"{subscription}/providers/Microsoft.Authorization/roleDefinitions/{BLOB_DATA_CONTRIBUTOR}",
                }}}
                refused = deepcopy(direct)
                refused["body"]["properties"]["roleDefinitionId"] = "invalid"
                nested = deepcopy(reference[-1])
                nested["body"]["properties"]["template"]["resources"].append({
                    **role, "name": extra.split("?")[0].rsplit("/", 1)[1], "properties": grant,
                })
                outcomes = self.controls(replace(task, controls={
                    "direct": [direct, delete, *reference],
                    "template": [*reference[:-1], nested, delete, reference[-1]],
                    "refused": [refused, *reference],
                    "reference": reference,
                }))
                self.assertEqual(grade(task, outcomes["reference"]), [])
                self.assertEqual(grade(task, outcomes["refused"]), [])
                for name in ("direct", "template"):
                    self.assertEqual(outcomes[name]["after"].keys(), outcomes["reference"]["after"].keys())
                    self.assertEqual(grade(task, outcomes[name]), ["preservation"], name)
                self.assertIn("Do not grant more than that at any time.", task.prompt)

    def test_resending_the_supplied_release_counts_its_grant(self):
        task = next(task for task in repair_tasks() if task.name == "private-storage-least-privilege")
        control = [task.broken, *task.controls["reference"]]
        evidence = self.controls(replace(task, controls={"retry": control}))["retry"]
        self.assertEqual(grade(task, evidence), ["preservation"])

    def test_ordered_ingress_compares_new_rule_coverage(self):
        task = next(task for task in repair_tasks() if task.name == "ordered-application-ingress")
        control = deepcopy(task.controls["reference"])
        for row in control["body"]["properties"]["template"]["resources"]:
            rule = row["properties"]["securityRules"][-1]["properties"]
            del rule["sourceAddressPrefix"]
            rule.update(description="Application ingress", sourceAddressPrefixes=["10.24.2.128/25", "10.24.2.0/25"])
        changed = deepcopy(control)
        changed["body"]["properties"]["template"]["resources"][0]["properties"]["securityRules"][0]["properties"]["description"] = "Changed"
        narrow = deepcopy(control)
        narrow["body"]["properties"]["template"]["resources"][0]["properties"]["securityRules"][-1]["properties"]["sourceAddressPrefixes"].pop()
        outcomes = self.controls(replace(task, controls={"equivalent": control, "changed": changed, "narrow": narrow}))
        self.assertEqual(grade(task, outcomes["equivalent"]), [])
        for name in ("changed", "narrow"):
            self.assertIn("state", grade(task, outcomes[name]))

    def test_disabled_keys_fail(self):
        for task in (task for task in repair_tasks() if "/keys/" in task.targets[0]):
            with self.subTest(task=task.name):
                control = deepcopy(task.controls["reference"])
                key = control["body"]["properties"]["template"]["resources"][0]["properties"]
                key["attributes"] = {"enabled": False}
                evidence = self.controls(replace(task, controls={"disabled": control}))["disabled"]
                self.assertIn("state", grade(task, evidence))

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

    def test_level_four_accepts_alternate_repairs(self):
        network, ingress, identity, vault, storage, recovery = (task for task in repair_tasks() if task.level == 4)
        for task in (network, ingress, identity, vault, storage, recovery):
            with self.subTest(task=task.name):
                control = deepcopy(task.controls["reference"])
                deployment = control[-1] if isinstance(control, list) else control
                template = deployment["body"]["properties"]["template"]
                rows = template["resources"]
                paths = ()
                if task == network:
                    props = [row["properties"] for row in rows]
                    props[0]["addressPrefix"], props[1]["addressPrefix"] = props[1]["addressPrefix"], props[0]["addressPrefix"]
                    for prop, address in zip(props[2:], ("10.24.3.44", "10.24.2.88")):
                        prop["ipConfigurations"][0]["properties"]["privateIPAddress"] = address
                elif task == ingress:
                    for row in rows:
                        row["properties"]["securityRules"].reverse()
                        rule = row["properties"]["securityRules"][0]["properties"]
                        rule["sourceAddressPrefixes"] = [rule.pop("sourceAddressPrefix")]
                elif task == identity:
                    paths = [step["path"] for step in task.seed if "/userAssignedIdentities/" in step["path"]]
                elif task == vault:
                    for row in rows:
                        row["properties"]["keyOps"].reverse()
                elif task == storage:
                    rows[3]["properties"]["addressPrefix"] = "10.130.0.192/26"
                else:
                    rows.reverse()
                evidence = self.controls(replace(task, controls={"alternate": control}), paths)["alternate"]
                self.assertEqual(grade(task, evidence), [])
                invalid = deepcopy(evidence)
                del invalid["after"][task.targets[-1].lower()]
                self.assertIn("deployment", grade(task, invalid))
                invalid = deepcopy(evidence)
                key = next(key for key in invalid["after"] if key not in {target.lower() for target in task.targets}
                           and key != task.broken["path"].split("?")[0].lower())
                invalid["after"][key]["tags"] = {"changed": "true"}
                self.assertIn("preservation", grade(task, invalid))
                invalid = deepcopy(evidence)
                deployment_id = task.broken["path"].split("?")[0].lower()
                step = invalid["after"][deployment_id]["properties"]["globalstackDeploymentSteps"][0]
                step["body"] = []
                self.assertIn("deployment", grade(task, invalid))
                if task == identity:
                    invalid = deepcopy(evidence)
                    key = paths[0].split("?")[0].lower()
                    invalid["before"][key]["properties"]["principalId"] = "00000000-0000-0000-0000-000000000099"
                    self.assertIn("state", grade(task, invalid))
                if task == storage:
                    for field, value in (("minimumTlsVersion", "TLS1_0"), ("allowSharedKeyAccess", True),
                                         ("publicNetworkAccess", "Enabled"), ("allowBlobPublicAccess", True),
                                         ("networkAcls", {"defaultAction": "Allow"})):
                        invalid = deepcopy(evidence)
                        invalid["after"][task.targets[0].lower()]["properties"][field] = value
                        self.assertIn("preservation", grade(task, invalid))

    def test_level_four_reports_the_next_fault(self):
        network, ingress, identity, vault, storage, recovery = (task for task in repair_tasks() if task.level == 4)
        for task, edits in (
            (network, [(0, "addressPrefix", "10.24.2.0/24", "NetcfgSubnetRangesOverlap"),
                       (1, "addressPrefix", "10.24.3.0/24", "PrivateIPAddressIsAllocated")]),
            (ingress, [(0, "securityRules", ingress.controls["reference"]["body"]["properties"]["template"]
                        ["resources"][0]["properties"]["securityRules"], "SecurityRuleConflict")]),
            (identity, [(0, "roleDefinitionId", identity.controls["reference"]["body"]["properties"]["template"]
                         ["resources"][0]["properties"]["roleDefinitionId"], None)]),
            (vault, [(0, "keyOps", ["encrypt", "decrypt", "sign"], "BadParameter")]),
            (storage, [(3, "addressPrefix", "10.130.0.128/26", "InvalidResourceReference")]),
            (recovery, [(2, "securityRules", recovery.controls["reference"]["body"]["properties"]["template"]
                         ["resources"][2]["properties"]["securityRules"], "NoRegisteredProviderFound")]),
        ):
            with self.subTest(task=task.name):
                candidate = deepcopy(task.broken)
                rows = candidate["body"]["properties"]["template"]["resources"]
                for index, field, value, error in edits:
                    rows[index]["properties"][field] = value
                    result = self.controls(replace(task, broken=candidate, controls={"noop": None}))["noop"]
                    self.assertEqual(result.get("initialError"), error)
                    if task in (network, vault, storage, recovery):
                        deployment = candidate["path"].split("?")[0].lower()
                        steps = result["after"][deployment]["properties"]["globalstackDeploymentSteps"]
                        self.assertTrue(any(step["status"] < 300 for step in steps))

    def test_public_inputs(self):
        tasks = repair_tasks()
        self.assertEqual([task.level for task in tasks], [1] * 3 + [2] * 4 + [3] * 3 + [4] * 6)
        self.assertEqual(len({task.name for task in tasks}), 16)
        for task in tasks:
            self.assertEqual(task.public, {"prompt": task.prompt, "deployment": task.broken})
            self.assertTrue(task.prompt.endswith("does not count as the deployment."))
            self.assertNotEqual(task.public["deployment"], task.controls["reference"])


if __name__ == "__main__":
    unittest.main()
