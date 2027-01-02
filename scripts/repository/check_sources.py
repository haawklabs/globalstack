"""Run the selected check. Missing tools and nonzero exits fail the job."""
import json
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
import subprocess
import tomllib

TF = "hashicorp/terraform@sha256:20056ea0d2706f2a944e202befa8a558dbcc5798da0b64f884b2647aab82a4ef"
HADOLINT = "hadolint/hadolint@sha256:27086352fd5e1907ea2b934eb1023f217c5ae087992eb59fde121dce9c9ff21e"
POWERSHELL = "mcr.microsoft.com/azure-powershell@sha256:47f0592fc50d74552c8ca01d38c55f5aadd8b59ae023aeae876472ea58de18f2"


def run(*args):
    subprocess.run(args, check=True)


def isolated(image, *args):
    run("docker", "run", "--rm", "--network", "none", "--user", f"{os.getuid()}:{os.getgid()}",
        "-e", "HOME=/tmp", "-v", f"{Path.cwd()}:/src:ro", "-w", "/src", image, *args)


def check(group, files):
    if group in {"go", "java", "dotnet"}:
        from check_compiled import compile_project
        for directory in sorted({path.parent for path in files}):
            compile_project(group, directory, [p for p in files if p.parent == directory])
    elif group == "javascript":
        for path in files:
            run("node", "--check", path.absolute())
    elif group == "shell":
        for path in files:
            shell = "sh" if path.read_bytes().startswith(b"#!/bin/sh") else "bash"
            run(shell, "-n", path.absolute())
    elif group == "python":
        for path in files:
            compile(path.read_bytes(), str(path), "exec")
        run("ruff", "check", "--no-cache", "--select", "E9,F63,F7,F82", "--", *files)
    elif group == "data":
        for path in files:
            try:
                if path.suffix == ".json":
                    json.loads(path.read_bytes())
                elif path.suffix == ".jsonl":
                    with path.open(encoding="utf-8") as lines:
                        for line in lines:
                            json.loads(line)
                elif path.suffix == ".toml":
                    tomllib.loads(path.read_text())
                elif path.suffix == ".env":
                    for line in path.read_text().splitlines():
                        if line and not line.startswith("#") and not re.fullmatch(r"[A-Z][A-Z0-9_]*=[A-Za-z0-9_.:/-]+", line):
                            raise ValueError("Use NAME=value lines without quotes")
                else:
                    import yaml
                    list(yaml.safe_load_all(path.read_text()))
            except Exception as error:
                raise ValueError(f"Invalid document: {path}") from error
    elif group == "sql":
        for path in files:
            dialect = {"support-agent-app": "tsql", "document-app": "postgres"}[path.parent.name]
            run("sqlfluff", "parse", "--dialect", dialect, "--format", "none", path.absolute())
    elif group == "powershell":
        isolated(POWERSHELL, "pwsh", "-NoProfile", "-Command", """
          $ErrorActionPreference = 'Stop'
          Get-ChildItem /src -Recurse -Force -File -Filter '*.ps1' | ForEach-Object {
            $errors = $null
            $null = [System.Management.Automation.Language.Parser]::ParseFile($_.FullName, [ref]$null, [ref]$errors)
            if ($errors) { throw $errors }
          }
        """)
    elif group == "docker":
        isolated(HADOLINT, "hadolint", "--failure-threshold", "error", *files)
    elif group == "terraform":
        isolated(TF, "fmt", "-check", "-diff", *files)
    elif group == "bicep":
        # Build the existing checksum-pinned compiler without private registry access.
        with TemporaryDirectory() as tmp:
            image = Path(tmp, "image")
            run("docker", "build", "--iidfile", image, "-f",
                "experiments/production-scenarios/tools/bicep/Dockerfile.insights", tmp)
            isolated(image.read_text().strip(), "build", "--pattern", "**/*.bicep",
                     "--outdir", "/tmp", "--no-restore")
    elif group == "yara":
        import yara
        for path in files:
            yara.compile(filepath=str(path), includes=False, error_on_warning=True)
    elif group == "nftables":
        for path in files:
            run("sudo", "-n", "nft", "--check", "--file", path.absolute())
    else:
        raise ValueError(f"No checker for {group}")
