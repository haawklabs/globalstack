"""Plan disjoint Inspect shards from reserved per-host worker budgets."""

import argparse
import json
import math
from pathlib import Path

from .capacity import shard


def allocate(hosts, total, target, start=0):
    shard(total, 0, 1, start)
    if type(target) is not int or not 1 <= target <= total:
        raise ValueError("target must be between one and the sample count")
    budgets = {}
    for host in hosts:
        name, slots = host["host"], host["slots"]
        if not isinstance(name, str) or not name.strip() or name.strip().casefold() in budgets:
            raise ValueError("missing or duplicate host")
        if type(slots) is not int or slots < 1:
            raise ValueError("invalid worker budget")
        budgets[name.strip().casefold()] = slots
    if sum(budgets.values()) < target:
        raise ValueError("insufficient reserved capacity")

    # Prefer larger hosts. Divide uneven allocations into equal-width
    # controllers so round-robin shards always contain enough samples.
    remaining = target
    chosen = {}
    for name, slots in sorted(budgets.items(), key=lambda pair: (-pair[1], pair[0])):
        chosen[name] = min(remaining, slots)
        remaining -= chosen[name]
        if not remaining:
            break
    width = math.gcd(*chosen.values())
    shards = target // width
    result = []
    for name, slots in chosen.items():
        for _ in range(slots // width):
            index = len(result)
            result.append(dict(host=name, index=index, shards=shards, start=start, total=total,
                               workers=width, samples=len(shard(total, index, shards, start))))
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("hosts", type=Path)
    parser.add_argument("--total", type=int, required=True)
    parser.add_argument("--target", type=int, required=True)
    parser.add_argument("--start", type=int, default=0)
    args = parser.parse_args()
    try:
        print(json.dumps(allocate(json.loads(args.hosts.read_text()), args.total, args.target, args.start)))
    except (ValueError, KeyError, TypeError, OSError) as error:
        parser.error(str(error))
