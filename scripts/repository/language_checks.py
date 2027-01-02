"""Classify every tracked file. An unrecognized source type needs a check before merge."""
import json
import os
from pathlib import Path
import re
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
    "data": ".json .jsonl .yaml .yml .cff .toml .env",
    "yara": ".yar",
    "docker": "",
    "nftables": ".nft",
}
SUFFIXES = {suffix: group for group, values in GROUPS.items() for suffix in values.split()}
NON_SOURCE = {".gitignore", ".dockerignore", ".gitleaksignore", ".nvmrc", "LICENSE",
              "NOTICE", "CODEOWNERS", "Dockerfile.dockerignore", "terraform.rc"}
# The verifier of the published 0.1.10 run pins these files and checks every byte. Anything else next to them is refused.
PUBLISHED_RUN = re.compile(r"experiments/private-storage/0\.1\.10/(SHA256SUMS|runs/run-[0-9]+/evidence/[a-z]+--[0-9]+\.json\.gz)")


def classify(path):
    if path.as_posix() == ".gitattributes" or PUBLISHED_RUN.fullmatch(path.as_posix()):
        return None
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


# A change here can alter the result of any check, so every group runs.
SHARED = (".github/", "scripts/repository/")
BICEP_COMPILER = "experiments/production-scenarios/tools/bicep/"


def affected(groups, changed):
    """Groups whose result can differ from the base commit, given the changed paths."""
    selected = set()
    for path in changed:
        name = path.as_posix()
        if "/" not in name or name.startswith(SHARED):
            return sorted(groups)
        if name.startswith(BICEP_COMPILER):
            selected.add("bicep")
        # A deleted file still changes the result for its group.
        group = classify(path)
        if group:
            selected.add(group)
    return sorted(selected & set(groups))


def changed_since(base):
    names = subprocess.check_output(["git", "diff", "--name-only", "--no-renames", "-z", base, "HEAD"]).split(b"\0")
    return [Path(os.fsdecode(name)) for name in filter(None, names)]


if __name__ == "__main__":
    groups = inventory()
    if len(sys.argv) == 1:
        print(json.dumps(sorted(groups)))
    elif sys.argv[1] == "--changed-since":
        _, base = sys.argv[1:]
        print(json.dumps(affected(groups, changed_since(base))))
    else:
        from check_sources import check
        group, = sys.argv[1:]
        files = groups[group]
        print(f"Checking {len(files)} tracked files for {group}", flush=True)
        check(group, files)
