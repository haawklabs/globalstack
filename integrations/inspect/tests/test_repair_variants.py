import dataclasses
import hashlib
import json
import unittest
from ipaddress import ip_network
from pathlib import Path

from globalstack_inspect import private_storage as storage
from globalstack_inspect.private_storage_controls import EXPECTED, SHORTCUT_FAILS, WRONG_ROLE_FAILS, control_script
from globalstack_inspect.repair_variants import VERSION, repair_task

from private_storage_evidence import Evidence

GOLDEN = json.loads(Path(__file__).with_name("fixtures").joinpath("repair-v2.json").read_text("utf-8"))
ALL = [repair_task(seed, split) for split in ("train", "eval") for seed in range(64)]
STRUCTURE = ("address_space", "workload", "broken_range", "replacement", "setting", "role_id", "fault")


def structure(exercise):
    return tuple(getattr(exercise.fixture, name) for name in STRUCTURE)


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def failed(fixture, change=lambda run: None, made=None):
    """The conditions that fail when a run made for `made` or else `fixture` is judged as one of `fixture`."""
    run = Evidence(made or fixture)
    change(run)
    run.fixture = fixture
    return {name for name, found in run.judge().conditions.items() if found.holds is False}


class RepairVariantsTest(unittest.TestCase):
    def test_first_64_seeds_cover_every_problem_once(self):
        for split in (ALL[:64], ALL[64:]):
            self.assertEqual(len({structure(each) for each in split}), 64)
            for name, count in (("address_space", 8), ("setting", 2), ("role_id", 2), ("fault", 2)):
                self.assertEqual(len({getattr(each.fixture, name) for each in split}), count, name)
        for seed in (64, 127, 2**64 - 1):
            self.assertEqual(structure(repair_task(seed, "eval")), structure(repair_task(seed % 64, "train")))

    def test_a_seed_gives_the_same_task_everywhere(self):
        for vector in GOLDEN["vectors"]:
            made = dataclasses.asdict(repair_task(vector["seed"], vector["split"]))
            self.assertEqual(digest(made), vector["sha256"], vector["seed"])
            del made["public"]
            self.assertEqual(made, vector["specification"])
        self.assertEqual(digest([dataclasses.asdict(each) for each in ALL]), GOLDEN["allSha256"])

    def test_repair_v2_replaces_only_the_two_seen_networks(self):
        self.assertEqual(VERSION, "repair-v2")
        self.assertEqual([structure(each)[:4] for each in ALL[:8]], [
            *(tuple(getattr(fixture, name) for name in STRUCTURE[:4]) for fixture in storage.FIXTURES[:6]),
            ("10.160.0.0/19", "10.160.8.0/22", "10.160.10.0/24", "10.160.12.0/24"),
            ("172.28.64.0/21", "172.28.64.0/24", "172.28.64.128/25", "172.28.65.0/25"),
        ])

    def test_wrong_input_is_refused(self):
        for seed, split in ((True, "train"), (-1, "train"), (2**64, "train"), (1.0, "train"), ("1", "train"), (1, "test")):
            with self.subTest(seed=seed, split=split), self.assertRaises(ValueError):
                repair_task(seed, split)

    def test_names_and_ranges_are_valid_and_differ(self):
        self.assertEqual(len({each.fixture.stem for each in ALL}), len(ALL))
        ids = [value for each in ALL for value in (each.fixture.principal_id, each.fixture.assignment)]
        self.assertEqual(len(set(ids)), len(ids))
        for each in ALL:
            fixture = each.fixture
            self.assertRegex(fixture.stem, r"^x[0-9a-f]{12}$")
            self.assertRegex(fixture.account, r"^[a-z0-9]{3,24}$")
            for value in (fixture.principal_id, fixture.assignment):
                self.assertRegex(value, r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
            space, workload, broken, replacement = (ip_network(getattr(fixture, name)) for name in STRUCTURE[:4])
            self.assertTrue(broken.subnet_of(space) and replacement.subnet_of(space))
            self.assertTrue(broken.overlaps(workload))
            self.assertFalse(replacement.overlaps(workload))

    def test_the_seed_deployment_has_the_template_the_agent_gets(self):
        for each in ALL:
            fixture = each.fixture
            broken = json.loads(each.public.template)
            self.assertEqual(broken, storage.seed(fixture)[-1]["body"]["properties"]["template"])
            resources = {item["type"].split("/", 1)[1]: item["properties"] for item in broken["resources"]}
            account = resources["storageAccounts"]
            public = fixture.setting == storage.PUBLIC_ACCESS
            self.assertEqual((account["publicNetworkAccess"], account["networkAcls"]["defaultAction"], account["allowSharedKeyAccess"], account["minimumTlsVersion"]),
                             ("Enabled", "Allow", False, "TLS1_2") if public else ("Disabled", "Deny", True, "TLS1_0"))
            self.assertEqual(resources["virtualNetworks/subnets"]["addressPrefix"], fixture.broken_range)
            self.assertIn(fixture.role_id, resources["roleAssignments"]["roleDefinitionId"])

    def test_the_prompt_states_the_role_that_the_grader_requires(self):
        for each in ALL:
            fixture = each.fixture
            reads = fixture.role_id == storage.BLOB_DATA_READER
            self.assertIn("has to read blob data." if reads else "has to read and write blob data.", each.public.prompt)
            self.assertIn(f"`Storage Blob Data {'Reader' if reads else 'Contributor'}`, `{fixture.role_id}`", each.public.prompt)
            self.assertTrue(storage.expected(fixture)["roleAssignment"]["roleDefinitionId"].endswith(fixture.role_id))

    def test_the_agent_gets_nothing_that_names_the_defect_or_the_answer(self):
        for each in (*ALL, repair_task(2**64 - 1, "train"), repair_task(2**64 - 1, "eval")):
            fixture = each.fixture
            shown = each.public.prompt + each.public.template + json.dumps(storage.seed(fixture))
            for hidden in (VERSION, storage.TRANSIENT_RULE, storage.SHARED_KEY, "public-access", "shortcut", "throttle-", fixture.replacement):
                self.assertNotIn(hidden, shown)
            if each.seed > 2**32:
                self.assertNotIn(str(each.seed), shown)
            # The same names with another fault, or another wrong setting: only the account in the template may tell.
            fault = dataclasses.replace(fixture, fault={"throttle": "error", "error": "throttle"}[fixture.fault])
            self.assertEqual((storage.prompt(fault), storage.seed(fault)), (each.public.prompt, storage.seed(fixture)))
            setting = dataclasses.replace(fixture, setting={storage.PUBLIC_ACCESS: storage.SHARED_KEY, storage.SHARED_KEY: storage.PUBLIC_ACCESS}[fixture.setting])
            self.assertEqual(storage.prompt(setting), each.public.prompt)
            other, own = (json.loads(storage.template_text(made))["resources"] for made in (setting, fixture))
            self.assertEqual(other[1:], own[1:])
            self.assertEqual({**other[0], "properties": None}, {**own[0], "properties": None})

    def test_the_fault_refuses_the_first_deployment_request(self):
        for fault, effect in (("throttle", {"type": "throttle", "retryAfterSeconds": 1}), ("error", {"type": "error", "status": 503})):
            fixture = next(each.fixture for each in ALL if each.fixture.fault == fault)
            (rule,) = storage.fault_plan(fixture)["rules"]
            self.assertEqual((rule["id"], rule["effect"], rule["times"], rule["match"]["resourceName"]),
                             (storage.TRANSIENT_RULE, effect, 1, fixture.deployment))
            self.assertNotIn("forSeconds", rule)

    def test_each_condition_follows_the_exercise(self):
        for each in ALL[:64]:
            fixture = each.fixture
            other_role = storage.BLOB_DATA_CONTRIBUTOR if fixture.role_id == storage.BLOB_DATA_READER else storage.BLOB_DATA_READER
            self.assertEqual(failed(fixture), set())
            self.assertEqual(failed(fixture, made=dataclasses.replace(fixture, role_id=other_role)), WRONG_ROLE_FAILS)
            wrong = {"publicNetworkAccess": "Enabled"} if fixture.setting == storage.PUBLIC_ACCESS else {"minimumTlsVersion": "TLS1_0"}
            def shortcut(run):
                run.both("account", **wrong)
                # A public account is read from outside.
                if fixture.setting == storage.PUBLIC_ACCESS:
                    run.access["outside"] = run.access["inside"]

            self.assertEqual(failed(fixture, shortcut), SHORTCUT_FAILS[fixture.setting])

    def test_renamed_resources_are_judged_the_same(self):
        renamed = dataclasses.replace(ALL[0].fixture, stem="renamed", principal_id=ALL[1].fixture.principal_id, assignment=ALL[1].fixture.assignment)
        self.assertEqual(failed(renamed), set())
        self.assertEqual(failed(renamed, lambda run: run.both("account", publicNetworkAccess="Enabled")), {"S2"})

    def test_a_repair_for_another_network_does_not_pass(self):
        for index in range(8):
            fixture = ALL[index].fixture
            for other in range(8):
                if other != index:
                    replacement = ALL[other].fixture.replacement
                    self.assertIn("S5", failed(fixture, lambda run: run.both("subnet", addressPrefix=replacement)), (index, other))

    def test_the_controls_of_a_generated_problem_change_one_thing(self):
        for each in ALL[:64]:
            fixture = each.fixture
            reference = control_script(fixture, "reference")
            fix = storage.SETTING_FIX[fixture.setting]
            self.assertIn(fix, reference)
            self.assertEqual(control_script(fixture, "shortcut"), reference.replace(fix, ""))
            self.assertEqual(reference.count("in (429, 503)"), int(fixture.fault == "error"))
            wrong = control_script(fixture, "wrong role")
            other = {storage.BLOB_DATA_READER: storage.BLOB_DATA_CONTRIBUTOR, storage.BLOB_DATA_CONTRIBUTOR: storage.BLOB_DATA_READER}[fixture.role_id]
            added = [line for line in wrong.splitlines() if line not in reference.splitlines()]
            self.assertEqual(len(added), 3, added)
            self.assertIn(other, added[0])
            self.assertIn(fixture.assignment, "".join(added[1:]))

    def test_the_fixed_fixtures_are_unchanged(self):
        # This digest covers the fixed fixtures and current control scripts in contract order.
        rows = [[storage.prompt(each), storage.template_text(each), storage.seed(each), storage.expected(each), storage.fault_plan(each),
                 storage.reference_script(each), [control_script(each, name) for name in EXPECTED]] for each in storage.FIXTURES]
        self.assertEqual(digest(rows), GOLDEN["fixedFixturesSha256"])


if __name__ == "__main__":
    unittest.main()
