"""Classify every tracked file. An unrecognized source type needs a check before merge."""
import json
import os
from pathlib import Path
import subprocess
import sys

GROUPS = {
    "javascript": ".js .mjs .cjs",
    "python": ".py",
    "shell": ".sh",
    "powershell": ".ps1",
    "java": ".java",
    "go": ".go .mod .sum",
    "dotnet": ".cs .csproj",
    "terraform": ".tf",
    "bicep": ".bicep",
    "sql": ".sql",
    "data": ".json .yaml .yml .cff .toml",
    "yara": ".yar",
    "docker": "",
    "nftables": ".nft",
}
SUFFIXES = {suffix: group for group, values in GROUPS.items() for suffix in values.split()}
NON_SOURCE = {".gitignore", ".dockerignore", ".gitleaksignore", ".nvmrc", "LICENSE",
              "NOTICE", "CODEOWNERS", "Dockerfile.dockerignore", "terraform.rc"}


def classify(path):
    if path.name in NON_SOURCE or path.suffix in {".md", ".txt", ".svg", ".ico", ".png", ".ttf"}:
        return None
    if path.name == "Dockerfile" or path.name.startswith("Dockerfile."):
        return "docker"
    if path.name == "pom.xml":
        return "java"
    if path.suffix not in SUFFIXES:
        raise ValueError(f"Register a quality check for {path}")
    return SUFFIXES[path.suffix]


def inventory():
    tracked = subprocess.check_output(["git", "ls-files", "-z"]).split(b"\0")
    groups = {}
    for name in filter(None, tracked):
        path = Path(os.fsdecode(name))
        group = classify(path)
        if group:
            groups.setdefault(group, []).append(path)
    if not groups:
        raise ValueError("No tracked source files found")
    return groups


if __name__ == "__main__":
    groups = inventory()
    if len(sys.argv) == 1:
        print(json.dumps(sorted(groups)))
    else:
        from check_sources import check
        group, = sys.argv[1:]
        files = groups[group]
        print(f"Checking {len(files)} tracked files for {group}", flush=True)
        check(group, files)
