import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from check_sources import check
from language_checks import classify, inventory


class LanguageChecks(unittest.TestCase):
    def test_all_client_manifests_select_a_build(self):
        for filename, group in (("pom.xml", "java"), ("Client.csproj", "dotnet"),
                                ("go.mod", "go"), ("go.sum", "go"), ("Dockerfile.bad", "docker")):
            self.assertEqual(classify(Path(filename)), group)

    def test_unknown_source_and_missing_check_are_errors(self):
        with self.assertRaises(ValueError):
            classify(Path("new-client/main.rs"))
        with self.assertRaises(ValueError):
            check("unknown", [Path("main.rs")])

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
            file.write_text("def broken(:")
            with self.assertRaises(SyntaxError):
                check("python", [file])

    def test_gate_rejects_skipped_cancelled_and_failed_jobs(self):
        workflow = Path(".github/workflows/ci.yml").read_text()
        gate = workflow.split("\n  gate:\n")[1]
        self.assertIn("if: always()", gate)
        self.assertIn("needs: [local, azure-cli, azure-powershell, azd, inventory, quality]", gate)
        command = gate.split("        run: |\n")[-1]
        names = ["INVENTORY", "QUALITY", "RESULT", "AZURE_CLI_RESULT", "AZURE_POWERSHELL_RESULT", "AZD_RESULT"]
        success = dict.fromkeys(names, "success")
        subprocess.run(["bash", "-ec", command], env=success, check=True)
        for name in names:
            for result in ("failure", "skipped", "cancelled"):
                env = {**success, name: result}
                self.assertNotEqual(subprocess.run(["bash", "-ec", command], env=env).returncode, 0)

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
