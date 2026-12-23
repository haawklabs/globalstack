"""Validate a completed soak.py --trace run against explicit per-worker budgets."""
import argparse
import json
import math
from pathlib import Path

from globalstack_inspect.capacity import shard


def positive(value):
    number = float(value)
    if not math.isfinite(number) or number <= 0:
        raise argparse.ArgumentTypeError("expected a finite positive budget")
    return number


def validate(lines, episodes, workers, max_p95_ms, max_handles, max_rss_mib):
    expected = [iter(shard(episodes, i, workers)) for i in range(workers)]
    samples = [[] for _ in expected]
    checkpoints = [0] * workers
    summary = None
    for line in lines:
        row = json.loads(line)
        if summary is not None:
            raise ValueError("trailing trace data")
        if "distinct" in row:
            summary = row
            continue
        i = row["worker"]
        if type(i) is not int or not 0 <= i < workers:
            raise ValueError("unexpected worker")
        if "seed" in row:
            if type(row["seed"]) is not int or row["seed"] != next(expected[i], None):
                raise ValueError("unexpected seed")
            elapsed = row["episode_ms"]
            reset = row["reset_ms"]
            if not (0 <= reset <= elapsed and math.isfinite(elapsed) and elapsed > 0):
                raise ValueError("invalid timing")
            samples[i].append(elapsed)
        else:
            if not checkpoints[i] < row["episodes"] == len(samples[i]):
                raise ValueError("invalid checkpoint")
            if not 0 < row["handles"] <= max_handles or not 0 < row["rss_bytes"] <= max_rss_mib * 2**20:
                raise ValueError(f"worker {i} exceeded resource budget")
            checkpoints[i] = row["episodes"]
    if not summary or summary["distinct"] != episodes or summary["episodes"] != episodes or (
            summary["workers"] != workers or summary["trace"] is not True or sum(checkpoints) != episodes
            or not all(summary[k] is True for k in ("adaptive", "defer_identity"))):
        raise ValueError("incomplete run or unexpected settings")
    result = []
    for i, times in enumerate(samples):
        p95 = sorted(times)[math.ceil(0.95 * len(times)) - 1]
        if p95 > max_p95_ms:
            raise ValueError(f"worker {i} p95 {p95:.3f} ms exceeds budget")
        result.append(p95)
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("trace", type=Path)
    parser.add_argument("--episodes", type=int, required=True)
    parser.add_argument("--workers", type=int, required=True, choices=range(1, 9))
    parser.add_argument("--max-p95-ms", type=positive, required=True)
    parser.add_argument("--max-handles", type=positive, required=True)
    parser.add_argument("--max-rss-mib", type=positive, required=True)
    args = parser.parse_args()
    with args.trace.open(encoding="utf-8") as lines:
        print(json.dumps({"p95_ms": validate(lines, args.episodes, args.workers, args.max_p95_ms,
                                             args.max_handles, args.max_rss_mib)}))
