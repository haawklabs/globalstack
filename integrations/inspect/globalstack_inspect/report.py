"""Counts the outcomes of a run against the attempts that were scheduled for it."""

from __future__ import annotations

import json
import sys
import uuid
from datetime import datetime, timezone
from typing import Any, Iterable

from .outcomes import FAILED, INFRASTRUCTURE_FAILURE, INVALID, OUTCOMES, PASSED

MANIFEST_KEY = "globalstack_manifest"
SCORER = "globalstack_state"
_VALUE = {PASSED: "C", FAILED: "I", INFRASTRUCTURE_FAILURE: "N", INVALID: "N"}


class ReportError(Exception):
    """The logs are not one attempt at what the manifest scheduled, so no rate is given."""


def new_manifest(tasks: Iterable[tuple[str, Iterable[Any]]], epochs: int = 1, scorer: str = SCORER) -> dict[str, Any]:
    """What a run is going to attempt, written before it starts: each task's name and sample IDs."""
    if type(epochs) is not int or epochs < 1:
        raise ValueError("epochs is a whole number above zero")
    if not isinstance(scorer, str) or not scorer:
        raise ValueError("scorer is the name of a scorer")
    listed = [{"name": name, "sampleIds": list(ids)} for name, ids in tasks]
    document = {"id": uuid.uuid4().hex, "createdAt": datetime.now(timezone.utc).isoformat(), "scorer": scorer,
                "epochs": epochs, "tasks": listed}
    _scheduled(document)
    return document


def _key(sample_id: Any) -> str:
    # 1 and "1" are different sample IDs to Inspect.
    return json.dumps(sample_id)


def _scheduled(manifest: dict[str, Any]) -> dict[str, set[tuple[str, int]]]:
    attempts: dict[str, set[tuple[str, int]]] = {}
    for task in manifest["tasks"]:
        ids = task["sampleIds"]
        if any(type(each) not in (int, str) for each in ids):
            raise ReportError(f"task {task['name']!r}: every sample needs an ID of its own, a string or a whole number")
        keys = {_key(each) for each in ids}
        if task["name"] in attempts or len(keys) != len(ids):
            raise ReportError(f"task {task['name']!r} or one of its sample IDs is listed twice")
        attempts[task["name"]] = {(key, epoch) for key in keys for epoch in range(1, manifest["epochs"] + 1)}
    return attempts


def _outcome(sample: dict[str, Any], scorer: str) -> tuple[str, str | None]:
    if sample.get("error"):
        return INFRASTRUCTURE_FAILURE, "the sample ended with an error"
    score = (sample.get("scores") or {}).get(scorer)
    if not isinstance(score, dict):
        return INFRASTRUCTURE_FAILURE, f"no score from {scorer}"
    outcome = (score.get("metadata") or {}).get("outcome")
    if not isinstance(outcome, str) or outcome not in OUTCOMES or score.get("value") != _VALUE[outcome]:
        return INFRASTRUCTURE_FAILURE, "the score does not hold an outcome that matches its value"
    return outcome, None if outcome in (PASSED, FAILED) else "; ".join(map(str, score["metadata"].get("reasons") or [])) or None


def _counts() -> dict[str, Any]:
    return {"scheduled": 0, **{outcome: 0 for outcome in OUTCOMES}}


def _rates(counts: dict[str, Any]) -> dict[str, Any]:
    scheduled = counts["scheduled"]
    unscored = counts[INFRASTRUCTURE_FAILURE] + counts[INVALID]
    return {**counts, "pass_rate": counts[PASSED] / scheduled if scheduled else None,
            "pass_rate_upper": (counts[PASSED] + unscored) / scheduled if scheduled else None}


def report(manifest: dict[str, Any], logs: Iterable[dict[str, Any]]) -> dict[str, Any]:
    """
    The four outcome counts for a manifest, from evaluation logs in Inspect's JSON form.

    Every scheduled attempt is counted once: one without a record, with an error or without a usable score is an
    infrastructure failure. Raises ReportError when the logs hold anything but one attempt at each scheduled sample.
    A log is taken only when the manifest names it under `evalIds`, which the runner adds when the run returns: the
    logs of a run that never returned are not counted.
    """
    scheduled = _scheduled(manifest)
    recorded: dict[str, dict[tuple[str, int], tuple[str, str | None]]] = {}
    for log in logs:
        spec = log.get("eval") or {}
        name = spec.get("task")
        if (spec.get("metadata") or {}).get(MANIFEST_KEY) != manifest["id"] or name not in scheduled:
            raise ReportError(f"a log of task {name!r} does not belong to this manifest")
        if name in recorded:
            raise ReportError(f"task {name!r} has more than one log: a retry or a rerun is a run of its own")
        # A retry keeps the metadata of the log it continues, but Inspect gives it an ID of its own.
        if not isinstance(spec.get("eval_id"), str) or spec["eval_id"] != (manifest.get("evalIds") or {}).get(name):
            raise ReportError(f"the log of task {name!r} is not the one this run wrote")
        if spec.get("eval_set_id") is not None or (spec.get("config") or {}).get("retry_on_error"):
            raise ReportError(f"task {name!r} ran with retries")
        recorded[name] = {}
        for sample in log.get("samples") or []:
            attempt = (_key(sample.get("id")), sample.get("epoch"))
            if attempt not in scheduled[name] or attempt in recorded[name]:
                raise ReportError(f"task {name!r}: sample {sample.get('id')!r}, epoch {sample.get('epoch')!r} was not scheduled or is recorded twice")
            if sample.get("error_retries"):
                raise ReportError(f"task {name!r}: sample {sample.get('id')!r} was retried")
            recorded[name][attempt] = _outcome(sample, manifest["scorer"])

    total, tasks, unscored = _counts(), {}, []
    for name, attempts in scheduled.items():
        counts = _counts()
        for attempt in sorted(attempts):
            outcome, reason = recorded.get(name, {}).get(attempt, (INFRASTRUCTURE_FAILURE, "no record of the attempt"))
            for each in (counts, total):
                each["scheduled"] += 1
                each[outcome] += 1
            if outcome not in (PASSED, FAILED):
                unscored.append({"task": name, "sampleId": json.loads(attempt[0]), "epoch": attempt[1], "outcome": outcome, "reason": reason})
        tasks[name] = _rates(counts)
    return {"manifest": manifest["id"], **_rates(total), "tasks": tasks, "unscored": unscored}


def read_log(path: str) -> dict[str, Any]:
    """An evaluation log as a dict. A `.json` log is read as it is; any other needs Inspect installed."""
    if path.endswith(".json"):
        with open(path, encoding="utf-8") as file:
            return json.load(file)
    from inspect_ai.log import read_eval_log

    return read_eval_log(path).model_dump(mode="json")


def main(argv: list[str]) -> int:
    if len(argv) < 1:
        print("usage: python -m globalstack_inspect.report MANIFEST [LOG ...]", file=sys.stderr)
        return 2
    try:
        with open(argv[0], encoding="utf-8") as file:
            manifest = json.load(file)
        result = report(manifest, [read_log(path) for path in argv[1:]])
    except (ReportError, OSError, ValueError, ImportError, KeyError, TypeError, AttributeError) as error:
        print(f"no report: {error}", file=sys.stderr)
        return 1
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
