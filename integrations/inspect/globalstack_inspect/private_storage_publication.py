"""Verifies the published run of the private storage task. Standard library and the grader modules only, without a network.

    python -m globalstack_inspect.private_storage_publication verify FOLDER

Anyone may have changed the folder. Nothing in it is parsed or unpacked until its checksum list has the digest pinned
here, which fixes every byte. It was made from a private run and checked for private content; the names of models,
providers and programs and the log paths are withheld.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import stat
import sys
from collections import Counter
from datetime import datetime
from pathlib import Path
from typing import Any

from . import private_storage_runs
from .grader import SEAL_DISAGREEMENT
from .private_storage import FIXTURES
from .private_storage_oracle import SETTINGS_CONTRACT
from .private_storage_runs import attempt_name, check_end, check_start, json_equal, regrade_records

VERSION = "0.1.10"
# The SHA-256 of the SHA256SUMS of each published run.
PINNED = {VERSION: "9691f099901f360536a14abb3e8d0fd608db70bed68f202947c4504e5f6933ba"}
EPOCHS = 6
RUN = "runs/run-01"
SUMS = "SHA256SUMS"
# Several times the largest file of the run.
MOST_BYTES = 256 * 1024
TOKENS = ("inputTokens", "outputTokens", "cachedInputTokens", "cacheWriteTokens", "totalTokens", "reasoningTokens")


class PublicationError(ValueError):
    pass


def require(condition: Any, message: str) -> None:
    if not condition:
        raise PublicationError(message)


def read_folder(root: Path | str) -> tuple[dict[str, bytes], dict[str, str]]:
    """Every file once, as bytes that have the published digests. Only these bytes are used later."""
    root = Path(root)

    def read(name: str) -> bytes:
        path = root / name
        require(stat.S_ISREG(path.lstat().st_mode), "the publication contains a link or a special file")
        with open(path, "rb") as file:
            data = file.read(MOST_BYTES + 1)
        require(len(data) <= MOST_BYTES, "a publication file is larger than the limit")
        return data

    listed = read(SUMS)
    require(hashlib.sha256(listed).hexdigest() == PINNED[VERSION], f"{SUMS} is not the one published for {VERSION}")
    # The digest above fixes the list, so its names are ours and need no check.
    hashes = {name: digest for digest, name in (line.split("  ") for line in listed.decode("ascii").splitlines())}
    remaining = {SUMS, *hashes}
    directories = {parent.as_posix() for name in remaining for parent in Path(name).parents if parent != Path(".")}
    mismatch = f"{SUMS} does not match the files"

    def scan(folder: Path, prefix: str) -> None:
        with os.scandir(folder) as entries:
            for entry in entries:
                name = prefix + entry.name
                require(name in directories or name in remaining, mismatch)
                is_directory = stat.S_ISDIR(entry.stat(follow_symlinks=False).st_mode)
                if name in directories:
                    require(is_directory, mismatch)
                    scan(folder / entry.name, name + "/")
                else:
                    require(not is_directory, mismatch)
                    remaining.remove(name)

    scan(root, "")
    require(not remaining, mismatch)
    files = {SUMS: listed}
    for name, digest in hashes.items():
        files[name] = read(name)
        require(hashlib.sha256(files[name]).hexdigest() == digest, mismatch)
    return files, hashes


def _seconds(start: str, end: str) -> float:
    return round((datetime.fromisoformat(end) - datetime.fromisoformat(start)).total_seconds(), 3)


def usage_totals(rows: list[dict[str, Any]]) -> dict[str, Any]:
    first = min((each["startedAt"] for each in rows), key=datetime.fromisoformat)
    last = max((each["endedAt"] for each in rows), key=datetime.fromisoformat)
    added = {key: None if any(each[key] is None for each in rows) else sum(each[key] for each in rows)
             for key in ("modelCalls", "modelRetries", *TOKENS)}
    return {"firstStartedAt": first, "lastEndedAt": last, "wallSeconds": _seconds(first, last),
            "summedElapsedSeconds": round(sum(each["elapsedSeconds"] for each in rows), 3),
            "summedModelSeconds": round(sum(each["modelSeconds"] for each in rows), 1), **added, "cost": None}


def summary(manifest: dict[str, Any], found: list[dict[str, Any]], regraded: int, differences: int) -> dict[str, Any]:
    """results.json, computed from the manifest and the records."""
    outcomes, frozen = Counter(each["outcome"] for each in found), manifest["frozen"]
    totals = {"scheduled": len(found), "passed": outcomes["passed"], "failed": outcomes["failed"],
              "unscored": len(found) - outcomes["passed"] - outcomes["failed"], "regraded": regraded, "differences": differences}
    fixtures = dict(sorted(Counter(each["fixture"] for each in found).items()))
    return {
        "schemaVersion": 1, "task": "private storage repair", "emulatorVersion": VERSION, "sourceCommit": frozen["commit"],
        "runs": [{"id": manifest["id"], "folder": RUN, "manifestSha256": None, "createdAt": manifest["createdAt"], "images": frozen["images"],
                  "fixtures": fixtures, "epochs": sorted({each["epoch"] for each in found}), "configurationId": manifest["model"], **totals,
                  "acceptanceRule": f"inconclusive: the draft rule is for five samples on each fixture, this run has {EPOCHS}, and no run of the controls is published with it"}],
        "agents": [{"agentId": frozen["agent"]["declares"]["agent"], "implementation": "external agent program, not the default Inspect agent",
                    "implementationSha256": frozen["agent"]["sha256"], "declares": frozen["agent"]["declares"], "configurationId": manifest["model"],
                    "servedConfigurations": [manifest["model"]], "settings": manifest["modelSettings"], "limits": manifest["limits"],
                    "inspectVersion": frozen["packages"]["inspect_ai"], "python": frozen["python"], **totals}],
        "costMethods": [],
        "totals": totals,
        "redaction": {"withheld": "Names of models, providers and programs. Labels stand for them.",
                      "evidence": "The compressed archives are the original bytes.",
                      "omitted": ["log paths", "the agent file path", "the declared program and its file hashes", "addresses of providers", "most package versions", "inference cost"]},
        "limitations": ["Samples repeat variants of one task, so they are not independent.",
                        "A perfect result on this task does not show general agent ability.",
                        "Grading the archives again checks the recorded evidence, not that the run happened as recorded.",
                        "Without the names nobody can repeat the inference exactly.",
                        "Neither private network reachability nor equivalence with Azure is shown."],
    }


def published_records(manifest, files, digest):
    require(manifest["kind"] == "model" and manifest.get("paired", False) is False,
            "the publication must be an unpaired model run")
    attempts = manifest["attempts"]
    digests = ("promptSha256", "templateSha256")
    require(all(each.keys() == {"fixture", "epoch", *digests}
                and all(isinstance(each[key], str) and re.fullmatch(r"[0-9a-f]{64}", each[key]) for key in digests)
                for each in attempts), "the manifest has invalid attempt fields")
    model = manifest["model"]
    require(isinstance(model, str) and bool(model), "the manifest has an invalid configuration")
    expected = {(fixture.stem, epoch) for fixture in FIXTURES for epoch in range(1, EPOCHS + 1)}
    require(len(attempts) == len(expected) and all(type(each["epoch"]) is int for each in attempts)
            and {(each["fixture"], each["epoch"]) for each in attempts} == expected,
            "the manifest does not contain the complete publication schedule")
    end_fields = {"outcome", "cause", "reasons", "failures", "conditions", "reports", "failedHandlers", "death",
                  "limit", "error", "images", "evidence", "failedDuringCall", "servedModels", "modelRetries",
                  "modelSeconds", "endedAt", "attempt", "manifestSha256"}
    records, names = [], set()
    for attempt in attempts:
        name = attempt_name(attempt)
        start, end, archive = (f"{RUN}/attempts/{name}.start.json", f"{RUN}/attempts/{name}.end.json",
                               f"{RUN}/evidence/{name}.json.gz")
        names.update((start, end, archive))
        require(start in files and end in files and archive in files, f"{name}: missing scheduled evidence")
        begun, record = json.loads(files[start]), json.loads(files[end])
        require(begun.keys() == {"startedAt", "manifestSha256"}, f"{name}: invalid start record fields")
        require(record.keys() == end_fields, f"{name}: invalid end record fields")
        check_start(begun, digest, name)
        if record["outcome"] == "passed":
            require(record["cause"] is None and record["reasons"] == [] and record["failures"] == []
                    and record["failedDuringCall"] is False and record["death"] is None,
                    f"{name}: invalid passing outcome metadata")
        check_end(record, attempt, digest, manifest.get("contract", SETTINGS_CONTRACT))
        require(record["servedModels"] == [model], f"{name}: served configuration differs from the request")
        record.update(name=name, fixture=attempt["fixture"], epoch=attempt["epoch"], startedAt=begun["startedAt"])
        records.append(record)
    require(names == {name for name in files if name.startswith((f"{RUN}/attempts/", f"{RUN}/evidence/"))},
            "the publication contains unscheduled evidence")
    return records


def check_usage(usage, manifest, found):
    by_name = {each["name"]: each for each in found}
    context = {"runId": manifest["id"], "agentId": manifest["frozen"]["agent"]["declares"]["agent"],
               "configurationId": manifest["model"], "costMethodId": None, "cost": None, "currency": None}
    rows = usage["rows"]
    for row in rows:
        record = by_name.pop(row["attempt"], None)
        require(record is not None, "usage rows do not match the scheduled attempts")
        shared = ("startedAt", "endedAt", "modelSeconds", "modelRetries")
        require(all(json_equal(row[key], record[key]) for key in shared)
                and all(json_equal(row[key], value) for key, value in context.items()),
                "a usage row differs from its attempt")
        require(all(type(row[key]) is int and row[key] >= 0 for key in ("modelCalls", "modelRetries", *TOKENS))
                and row["modelCalls"] > 0,
                "a usage row has an invalid count")
        require(row["totalTokens"] == sum(row[key] for key in TOKENS[:4])
                and row["reasoningTokens"] <= row["outputTokens"], "a usage row has invalid token totals")
        started, ended = (datetime.fromisoformat(row[key]) for key in ("startedAt", "endedAt"))
        require(started.tzinfo is not None and ended.tzinfo is not None, "a usage row has invalid timing")
        elapsed = (ended - started).total_seconds()
        model = row["modelSeconds"]
        require(started <= ended and json_equal(row["elapsedSeconds"], round(elapsed, 3))
                and type(model) in (int, float) and math.isfinite(model) and model >= 0 and model == round(model, 1),
                "a usage row has invalid timing")
    require(not by_name, "usage rows do not match the scheduled attempts")
    require(json_equal(usage["totals"], usage_totals(rows)), "the totals in usage.json differ from its rows")


def check_run(files: dict[str, bytes], hashes: dict[str, str]) -> dict[str, Any]:
    """Grade and check the complete run using the authenticated bytes."""
    path = f"{RUN}/manifest.json"
    manifest, digest = json.loads(files[path]), hashes[path]
    found = published_records(manifest, files, digest)
    check_usage(json.loads(files["usage.json"]), manifest, found)
    require(all(json_equal(each["images"], manifest["frozen"]["images"]) for each in found),
            "the attempt images differ from the manifest")
    def read_archive(each):
        name = f"{RUN}/evidence/{each['name']}.json.gz"
        return files[name], hashes[name]

    chains = set()

    async def grade_archive(evidence, each):
        name = each["name"]
        try:
            baseline, receipt = evidence["baseline"], evidence["receipt"]
            start, begun, receipt_start, sealed, end = stamps = tuple(map(datetime.fromisoformat, (
                each["startedAt"], baseline["started_at"], receipt["startedAt"], receipt["sealed"], each["endedAt"],
            )))
            within = (all(stamp.tzinfo is not None for stamp in stamps)
                      and start <= begun == receipt_start <= sealed <= end)
        except (KeyError, TypeError, ValueError, OverflowError):
            within = False
        require(within, f"{name}: evidence timestamps do not fit the attempt interval")
        graded = await private_storage_runs._grade_again(evidence, each["fixture"])
        require(f"activity chain does not verify: {SEAL_DISAGREEMENT}" not in graded["reasons"],
                f"{name}: {SEAL_DISAGREEMENT}")
        chain = graded.get("chainId")
        require(graded.get("chainVerified") is True and isinstance(chain, str) and bool(chain)
                and chain == baseline["chain_id"] == receipt["chainId"], f"{name}: invalid evidence chain")
        require(chain not in chains, f"{name}: duplicate evidence chain")
        chains.add(chain)
        return graded

    replay_message = ("grading the archives again differs. Preserve the published files. "
                      "Review the changed verdicts and record an explicit compatibility decision. First differences: ")
    regraded, differences = regrade_records(found, read_archive, manifest.get("contract"), show_values=False, grade_archive=grade_archive)
    require(not differences, replay_message + ", ".join(differences[:3]))
    require(regraded == len(found) and all(each["outcome"] == "passed" for each in found), "not every sample is graded again as passed")
    derived = summary(manifest, found, regraded, len(differences))
    derived["runs"][0]["manifestSha256"] = digest
    require(json_equal(json.loads(files["results.json"]), derived), "results.json differs from what the records give")
    return derived


def verify_publication(root: Path | str) -> dict[str, Any]:
    """Raises when the folder is not the published one, or when grading it again differs."""
    try:
        files, hashes = read_folder(root)
    except PublicationError:
        raise
    except (OSError, ValueError):
        raise PublicationError("could not read the publication folder or its files") from None
    try:
        return check_run(files, hashes)
    except PublicationError:
        raise
    except Exception:
        raise PublicationError("could not validate the published manifest, records or archives") from None


def main(argv: list[str]) -> int:
    if len(argv) != 2 or argv[0] != "verify":
        print("usage: python -m globalstack_inspect.private_storage_publication verify FOLDER", file=sys.stderr)
        return 2
    try:
        totals = verify_publication(argv[1])["totals"]
    except PublicationError as error:
        print(f"not verified: {error}", file=sys.stderr)
        return 1
    print("Scheduled {scheduled}, passed {passed}, failed {failed}, unscored {unscored}\n"
          "Regraded {regraded} archives, {differences} differences\nChecksums and published totals verified".format(**totals))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
