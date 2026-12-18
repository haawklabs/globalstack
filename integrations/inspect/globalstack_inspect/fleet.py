"""Verify sample windows from trusted controllers with bounded UTC clock error."""

import argparse
import json
import time
from pathlib import Path

from .capacity import peak_overlap, shard


def anchor():
    """Bracket the UTC sample to account for scheduling between clock reads."""
    before = time.monotonic_ns()
    wall = time.time_ns()
    return before, wall, time.monotonic_ns()


def report(args, windows, clock):
    before, utc, after = clock
    if type(args.clock_error_ms) is not int or args.clock_error_ms < 0:
        raise ValueError("supply a nonnegative bound on clock error and drift")
    if not args.run_id or not args.run_id.strip():
        raise ValueError("supply a shared run identifier")
    return dict(version=1, run=args.run_id, split=args.split, total=args.total, start=args.start,
                shards=args.shards, index=args.index, uncertainty_ns=args.clock_error_ms * 10**6 + after - before,
                windows=[[name, utc + begin - before, utc + end - before] for name, begin, end in windows])


def require_peak(target, available):
    if type(target) is not int or target < 1:
        raise ValueError("peak target must be a positive integer")
    if available < target:
        raise ValueError(f"required peak {target}, available lower bound {available}")


def verify(reports, *, min_peak=None):
    if not reports:
        raise ValueError("empty fleet")
    first = reports[0]
    keys = ("version", "run", "split", "total", "start", "shards")
    if (type(first["version"]) is not int or first["version"] != 1 or first["split"] not in ("train", "eval")
            or not isinstance(first["run"], str) or not first["run"].strip()):
        raise ValueError("invalid run metadata")
    seen = set()
    certified = []
    total = 0
    for row in reports:
        if any(type(row[k]) is not type(first[k]) or row[k] != first[k] for k in keys):
            raise ValueError("mixed runs")
        index = row["index"]
        seeds = shard(row["total"], index, row["shards"], row["start"])
        if index in seen:
            raise ValueError("duplicate shard")
        seen.add(index)
        error = row["uncertainty_ns"]
        if type(error) is not int or error < 0:
            raise ValueError("invalid clock uncertainty")
        windows = row["windows"]
        if len(windows) != len(seeds):
            raise ValueError("wrong number of intervals")
        peak_overlap((f"{row['split']}-{seed}" for seed in seeds), windows)
        for name, begin, end in windows:
            total += 1
            # Only the interior is guaranteed active under the supplied bound.
            if begin + error < end - error:
                certified.append((name, begin + error, end - error))
    if len(seen) != first["shards"]:
        raise ValueError("incomplete fleet")
    peak = peak_overlap((w[0] for w in certified), certified) if certified else 0
    if min_peak is not None:
        require_peak(min_peak, peak)
    return dict(samples=total, guaranteed_peak_lower_bound=peak, uncertain_windows=total-len(certified))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--min-peak", type=int, help="fail unless this many solver windows provably overlap")
    parser.add_argument("reports", nargs="+", type=Path)
    args = parser.parse_args()
    try:
        result = verify([json.loads(path.read_text()) for path in args.reports], min_peak=args.min_peak)
    except (ValueError, KeyError, TypeError) as error:
        parser.error(str(error))
    print(json.dumps(result))
