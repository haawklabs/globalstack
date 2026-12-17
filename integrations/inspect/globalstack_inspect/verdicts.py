"""Offline comparison for independently graded, preselected held-out trials."""

import re
from collections import Counter
from dataclasses import dataclass


@dataclass(frozen=True)
class Verdict:
    task: str  # include the task revision
    seed: int
    artifact_sha256: str
    outcome: str


def _index(rows):
    result = {}
    for row in rows:
        if (not isinstance(row.task, str) or not row.task.strip() or type(row.seed) is not int
                or row.seed < 0 or not isinstance(row.artifact_sha256, str)
                or not re.fullmatch("[a-f0-9]{64}", row.artifact_sha256)
                or row.outcome not in ("pass", "fail", "unsupported", "error")):
            raise ValueError("invalid trial")
        key = row.task, row.seed, row.artifact_sha256
        if key in result:
            raise ValueError("duplicate trial")
        result[key] = row.outcome
    if not result:
        raise ValueError("empty evidence")
    return result


def compare(local, azure):
    """Aggregate without exposing task inputs. Unknown rates serialize as null."""
    left, right = _index(local), _index(azure)
    pairs = Counter((left[k], right[k]) for k in left.keys() & right.keys())
    tp, tn = pairs["pass", "pass"], pairs["fail", "fail"]
    fp, fn = pairs["pass", "fail"], pairs["fail", "pass"]
    conclusive = tp + tn + fp + fn

    def rate(n, d):
        return n / d if d else None

    return {
        "local_only": len(left.keys() - right.keys()),
        "azure_only": len(right.keys() - left.keys()),
        "paired": sum(pairs.values()), "conclusive": conclusive,
        "inconclusive": sum(pairs.values()) - conclusive,
        "pairs_local_then_azure": {f"{a}/{b}": count for (a, b), count in sorted(pairs.items())},
        "false_passes": fp, "false_rejections": fn,
        "false_pass_rate": rate(fp, tn + fp),
        "false_rejection_rate": rate(fn, tp + fn),
        "azure_failure_given_local_pass": rate(fp, tp + fp),
    }
