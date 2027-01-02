import difflib
import json
import re
import tempfile
import unittest
from pathlib import Path

from globalstack_inspect.repair_variants import repair_tasks
import repair_repository as repository
from repair_repository import _git, export, grade_predictions


def rows(path):
    return [json.loads(line) for line in path.read_text().splitlines()]


class RepairRepositoryTest(unittest.TestCase):
    def test_seed_environment(self):
        tasks = {task.name: task for task in repair_tasks()}
        for name, task in tasks.items():
            with self.subTest(task=name):
                context = repository._environment(Path.cwd(), task)
                self.assertEqual(context, repository._environment(Path.cwd(), task))
                self.assertEqual(set(context), {"resources", "deployments", "roleDefinitions"})
                ids = [row["id"].lower() for row in context["resources"]]
                self.assertEqual(ids, sorted(set(ids)))
                for write in task.seed:
                    path = write["path"].split("?")[0].lower()
                    if "/deployments/" not in path:
                        self.assertIn(path, ids)
                history = [row["id"].lower() for row in context["deployments"]]
                self.assertEqual(history, [write["path"].split("?")[0].lower() for write in task.seed
                                           if "/deployments/" in write["path"]])
                self.assertNotIn(task.broken["path"].split("?")[0].lower(), history)
                self.assertNotIn('"globalstackDeploymentSteps"', json.dumps(context))
                if task.challenge:
                    self.assertEqual([row["properties"]["provisioningState"] for row in context["deployments"]],
                                     ["Succeeded", "Failed", "Succeeded", "Failed"]
                                     if len(history) == 4 else ["Succeeded", "Succeeded"])
                if name == "managed-identity-blob-reader":
                    principals = [row["properties"]["principalId"] for row in context["resources"]
                                  if row["type"] == "Microsoft.ManagedIdentity/userAssignedIdentities"]
                    self.assertEqual(len(set(principals)), 2)
                if name in ("managed-identity-blob-reader", "storage-role-definition"):
                    roles = {row["properties"]["roleName"] for row in context["roleDefinitions"]}
                    self.assertTrue({"Storage Blob Data Reader", "Storage Blob Data Contributor"} <= roles)

    def test_repository_round_trip(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as tmp:
            root = Path(tmp)
            export(root / "one")
            export(root / "two")
            records = rows(root / "one/instances.jsonl")
            self.assertEqual(records, rows(root / "two/instances.jsonl"))
            tasks = repair_tasks()
            self.assertEqual(len(tasks), 16)
            eligible = {t.name: t for t in tasks if isinstance(t.controls["reference"], dict)}
            self.assertEqual(set(eligible), {r["instance_id"] for r in records})
            public = rows(root / "one/problems.jsonl")
            self.assertEqual(public, [{k: r[k] for k in
                                      ("instance_id", "repo", "base_commit", "problem_statement", "version")}
                                     for r in records])
            for task in tasks:
                repo = root / "one" / task.name
                self.assertEqual({p.name for p in repo.iterdir()},
                                 {".git", "README.md", "deployment.json", "environment.json"})
                self.assertIn("environment.json", (repo / "README.md").read_text())
                self.assertEqual(_git(repo, "show", "HEAD:environment.json"), (repo / "environment.json").read_bytes())
                self.assertEqual(json.loads((repo / "deployment.json").read_text()), task.broken["body"])
                other = root / "two" / task.name
                self.assertEqual(_git(repo, "rev-list", "HEAD"), _git(other, "rev-list", "HEAD"))
                self.assertEqual(len(_git(repo, "rev-list", "HEAD").splitlines()), 1)
                (repo / ".git/config").write_text("invalid configuration")

            for record in records:
                prompt = eligible[record["instance_id"]].prompt
                self.assertEqual(record["problem_statement"], prompt.split(" The given deployment fails.")[0]
                                 + " The deployment in deployment.json fails. Return a patch of deployment.json that corrects it.")

            predictions = root / "predictions.jsonl"
            for control, outcome in (("reference", "resolved"), ("wrong", "unresolved"),
                                     ("unchanged", "unresolved"), ("empty", "empty patch")):
                guesses = []
                for record in records:
                    name = record["instance_id"]
                    before = (root / "two" / name / "deployment.json").read_text()
                    after = (json.dumps(eligible[name].controls["wrong"]["body"], indent=2) + "\n"
                             if control == "wrong" else before + "\n")
                    diff = "".join(difflib.unified_diff(before.splitlines(True), after.splitlines(True),
                                                        "a/deployment.json", "b/deployment.json"))
                    # diff -u adds the time of each file.
                    dated = re.sub(r"(?m)^((?:---|\+\+\+) [ab]/deployment\.json)$", "\\1\t2026-09-02 00:00:00 +0000", record["patch"])
                    patch = {"reference": dated if record is records[0] else record["patch"], "empty": ""}.get(control, diff)
                    guesses.append(dict(instance_id=name, model_name_or_path="control", model_patch=patch))
                    # A grader must not trust the exported checkout or its records.
                    (root / "one" / name / "deployment.json").write_text("invalid")
                    (root / "one" / name / "environment.json").write_text("invalid")
                (root / "one/instances.jsonl").write_text("invalid")
                predictions.write_text("".join(json.dumps(row) + "\n" for row in guesses))
                report = grade_predictions(root / "one", predictions)
                self.assertEqual(report[outcome], sorted(eligible), report)
                self.assertEqual(report["error"], {})

            name = records[0]["instance_id"]
            patch = records[0]["patch"]
            for reason, candidate in (
                ("path", patch.replace("deployment.json", "README.md")),
                ("path", patch.replace("--- a/deployment.json", "--- a/deployment.json\tother")),
                ("path", patch.replace("+++ b/deployment.json", "+++ b/deployment.json\t2026-09-02 ........")),
                ("path", patch.replace("--- a/deployment.json", "--- a/deployment.json\t2026-09-02 00:00:00 +0000 other")),
                ("path", patch.replace(" b/deployment.json\n", " b/deployment.json\t2026-09-02 00:00:00 +0000\n", 1)),
                ("path", patch.replace("deployment.json", "environment.json")),
                ("path", patch.replace("deployment.json", "../deployment.json")),
                ("rename", "diff --git a/deployment.json b/deployment.json\nrename from deployment.json\nrename to other\n"),
                ("mode", "diff --git a/deployment.json b/deployment.json\nold mode 100644\nnew mode 100755\n"),
                ("mode", "diff --git a/deployment.json b/deployment.json\nnew file mode 120000\n"),
                ("binary", "diff --git a/deployment.json b/deployment.json\nGIT binary patch\n"),
                ("size", " " * (256 * 1024 + 1)),
                ("path", patch + patch.replace("deployment.json", "README.md")),
                ("path", patch + patch[patch.index("--- "):].replace("deployment.json", "README.md")),
            ):
                with self.subTest(reason=reason, candidate=candidate[:80]):
                    predictions.write_text(json.dumps(dict(instance_id=name, model_name_or_path="control",
                                                          model_patch=candidate)) + "\n")
                    self.assertIn(reason, grade_predictions(root / "one", predictions)["error"][name])

            for ids, reason in (((name, name), "duplicate"), (("unknown",), "unknown")):
                predictions.write_text("".join(json.dumps(dict(instance_id=i, model_name_or_path="control",
                                                               model_patch=patch)) + "\n" for i in ids))
                self.assertIn(reason, grade_predictions(root / "one", predictions)["error"][ids[0]])


if __name__ == "__main__":
    unittest.main()
