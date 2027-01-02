import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from check_sources import check
from language_checks import affected, classify, inventory


class LanguageChecks(unittest.TestCase):
    def test_all_client_manifests_select_a_build(self):
        for filename, group in (("pom.xml", "java"), ("Client.csproj", "dotnet"),
                                ("go.mod", "go"), ("go.sum", "go"), ("Dockerfile.bad", "docker"), ("rows.jsonl", "data"), ("sample.env", "data")):
            self.assertEqual(classify(Path(filename)), group)

    def test_unknown_source_and_missing_check_are_errors(self):
        with self.assertRaises(ValueError):
            classify(Path("new-client/main.rs"))
        with self.assertRaises(ValueError):
            check("unknown", [Path("main.rs")])

    def test_only_the_pinned_files_of_a_published_run_need_no_check(self):
        run = "experiments/private-storage/0.1.10/"
        for name in (".gitattributes", run + "SHA256SUMS", run + "runs/run-01/evidence/ledger--1.json.gz"):
            self.assertIsNone(classify(Path(name)))
        for name in ("docs/.gitattributes", "docs/SHA256SUMS", "docs/ledger--1.json.gz", run + "runs/run-01/ledger--1.json.gz",
                     run + "extra.gz", run + "runs/run-01/evidence/tool.tar.gz", "experiments/private-storage/0.1.11/SHA256SUMS",
                     "experiments/private-storage/0x1x10/SHA256SUMS", "experiments/private-storage/.../SHA256SUMS"):
            with self.subTest(name), self.assertRaises(ValueError):
                classify(Path(name))

    def test_empty_inventory_is_an_error(self):
        with patch("language_checks.subprocess.check_output", return_value=b""):
            with self.assertRaises(ValueError):
                inventory()

    def test_missing_tool_is_an_error(self):
        with patch.dict(os.environ, {"PATH": ""}):
            with self.assertRaises(FileNotFoundError):
                check("javascript", [Path("example.js")])

    def test_invalid_input_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp, "bad input.sh")
            file.write_text("if true; then\n")
            with self.assertRaises(subprocess.CalledProcessError):
                check("shell", [file])
            settings = Path(tmp, "bad.env")
            for text in ("lower=1", "NAME", "NAME=$(id)", "export NAME=1"):
                settings.write_text(text + "\n")
                with self.subTest(text), self.assertRaises(ValueError):
                    check("data", [settings])
            file.write_text("def broken(:")
            with self.assertRaises(SyntaxError):
                check("python", [file])

    def test_gate_rejects_skipped_cancelled_and_failed_jobs(self):
        workflow = Path(".github/workflows/ci.yml").read_text()
        gate = workflow.split("\n  gate:\n")[1]
        self.assertIn("if: always()", gate)
        self.assertIn("needs: [conformance, census, local, scenarios, inspect, inference, azure-cli, azure-powershell, azd, inventory, quality]", gate)
        command = gate.split("        run: |\n")[-1]
        names = ["INVENTORY", "QUALITY", "CONFORMANCE", "CENSUS", "RESULT", "SCENARIOS", "INSPECT_RESULT",
                 "INFERENCE_RESULT", "AZURE_CLI_RESULT", "AZURE_POWERSHELL_RESULT", "AZD_RESULT"]
        smokes = names[-3:]
        # The queue, the daily run and a manual run require every job.
        for event in ("merge_group", "schedule", "workflow_dispatch"):
            expected = {**dict.fromkeys(names, "success"), "EVENT": event, "LANGUAGES": '["javascript"]'}
            self.assert_gate(command, names, expected)
        # A pull request leaves the CLI smokes to the queue and must not report them any other way.
        expected = {**dict.fromkeys(names, "success"), **dict.fromkeys(smokes, "skipped"),
                    "EVENT": "pull_request", "LANGUAGES": '["javascript"]'}
        self.assert_gate(command, names, expected)
        # Quality may be skipped only when no language group is affected.
        expected = {**dict.fromkeys(names, "success"), "QUALITY": "skipped", "EVENT": "merge_group", "LANGUAGES": "[]"}
        self.assert_gate(command, names, expected)

    def assert_gate(self, command, names, expected):
        subprocess.run(["bash", "-ec", command], env=expected, check=True)
        for name in names:
            for result in ("success", "failure", "skipped", "cancelled"):
                if result != expected[name]:
                    env = {**expected, name: result}
                    self.assertNotEqual(subprocess.run(["bash", "-ec", command], env=env).returncode, 0, (name, result))

    def test_pull_requests_defer_only_node_24_and_the_cli_smokes(self):
        workflow = Path(".github/workflows/ci.yml").read_text()
        self.assertEqual(workflow.count("node: ${{ fromJSON(github.event_name == 'pull_request' && '[22]' || '[22, 24]') }}"), 3)
        self.assertEqual(workflow.count("    if: github.event_name != 'pull_request'\n"), 3)
        for job in ("conformance", "census", "local", "scenarios", "inspect", "inference", "inventory"):
            body = workflow.split(f"\n  {job}:\n")[1].split("\n    steps:\n")[0]
            self.assertNotIn("    if:", body)

    def test_changed_paths_select_the_groups_they_can_affect(self):
        groups = {name: [] for name in ("javascript", "python", "go", "bicep", "docker", "data")}
        select = lambda *paths: affected(groups, [Path(path) for path in paths])
        self.assertEqual(select("packages/core/src/store.mjs", "docs/guide.md"), ["javascript"])
        self.assertEqual(select("docs/guide.md"), [])
        self.assertEqual(select("clients/go/go.sum", "clients/go/removed.go"), ["go"])
        self.assertEqual(select("experiments/production-scenarios/tools/bicep/Dockerfile.insights"), ["bicep", "docker"])
        # Shared check code, workflows and root files can change any result.
        for path in ("scripts/repository/check_sources.py", ".github/workflows/ci.yml", "package.json", "README.md"):
            self.assertEqual(select(path), sorted(groups))
        with self.assertRaises(ValueError):
            select("new-client/main.rs")
        # A group with no tracked files left has nothing to check.
        self.assertEqual(select("fixtures/rules/only.yar"), [])

    def test_maven_download_retries_before_failing(self):
        from check_compiled import MAVEN_FETCH
        for failures, code, calls in ((0, 0, 1), (2, 0, 3), (3, 1, 3)):
            with self.subTest(failures=failures), tempfile.TemporaryDirectory() as tmp:
                count = Path(tmp, "count")
                count.write_text("")
                fake = Path(tmp, "mvn")
                fake.write_text(f'#!/bin/sh\necho x >> "{count}"\ntest "$(wc -l < "{count}")" -gt {failures}\n')
                fake.chmod(0o755)
                env = {"PATH": f"{tmp}:{os.environ['PATH']}", "MAVEN_RETRY_DELAY": "0"}
                self.assertEqual(subprocess.run(["sh", "-ec", MAVEN_FETCH], env=env).returncode, code)
                self.assertEqual(len(count.read_text().splitlines()), calls)


if __name__ == "__main__":
    unittest.main()
