"""Admission estimates for the two-service Compose profile, per local runner."""

from __future__ import annotations

import os
from pathlib import Path
from typing import NamedTuple


class Capacity(NamedTuple):
    cpus: float
    memory: int
    descriptors: int
    processes: int | None = None


def _read(name):
    try:
        return Path(name).read_text().strip()
    except OSError:
        return ""


def local_capacity() -> Capacity:
    """Use affinity and cgroup v2 bounds in addition to host availability."""
    import psutil  # installed with Inspect
    process = psutil.Process()
    try:
        cpus = len(process.cpu_affinity())
    except (AttributeError, OSError, psutil.Error):
        cpus = os.cpu_count() or 1
    free = psutil.virtual_memory().available
    pids = None
    try:
        import resource
        limit = resource.getrlimit(resource.RLIMIT_NOFILE)[0]
        files = limit - process.num_fds() if limit != resource.RLIM_INFINITY else 2**31
    except ImportError:
        files = 2**31
    base = Path("/sys/fs/cgroup")
    relative = next((x[3:] for x in _read("/proc/self/cgroup").splitlines() if x.startswith("0::")), "/")
    path = base / relative.lstrip("/") if ".." not in relative.split("/") else base
    while path == base or base in path.parents:
        quota = _read(path / "cpu.max").split()
        if len(quota) == 2 and quota[0].isdigit():
            cpus = min(cpus, int(quota[0]) / int(quota[1]))
        for kind in ("memory", "pids"):
            top, used = (_read(path / f"{kind}.{key}") for key in ("max", "current"))
            if top.isdigit() and used.isdigit():
                left = int(top) - int(used)
                if kind == "memory":
                    free = min(free, left)
                else:
                    pids = left if pids is None else min(left, pids)
        path = path.parent
    return Capacity(cpus, free, files, pids)


def admission(host: Capacity, count: int, network_slots: int, ceiling: int | None = None):
    """Allow 2 CPU, 1536 MiB per sandbox pair, plus host and controller reserves."""
    limits = dict(samples=count, networks=network_slots, cpu=int(host.cpus // 2),
                  memory=(host.memory - 1024**3) // (1536 * 1024**2),
                  files=(host.descriptors - 64) // 16)
    if host.processes is not None:
        limits["processes"] = (host.processes - 16) // 8
    if ceiling is not None:
        limits["operator"] = ceiling
    for name, value in limits.items():
        if type(value) is not int or value < 1:
            raise ValueError(f"insufficient {name} budget for a sandbox pair")
    return min(limits.values()), limits


def shard(total, index, shards, start=0):
    if (any(type(x) is not int for x in (total, index, shards, start)) or not 0 <= index < shards <= total
            or start < 0 or start + total > 2**64):
        raise ValueError("invalid episode range or shard")
    return range(start + index, start + total, shards)


# Runs before the agent in a newly provisioned Compose sandbox. This is a
# misconfiguration check, never an access control or part of the task score.
CLAIM_WORKSPACE = """
from pathlib import Path
root = Path('/workspace')
if any(root.iterdir()):
    raise SystemExit('expected an empty sample workspace')
(root / '.globalstack-sample').mkdir()
"""


def peak_overlap(expected, intervals):
    """Count simultaneous sample windows on one controller's monotonic clock."""
    remaining = set(expected)
    if not remaining:
        raise ValueError("empty sample set")
    events = []
    for sample, start, end in intervals:
        if (sample not in remaining or type(start) is not int or type(end) is not int
                or start < 0 or end <= start):
            raise ValueError("invalid sample interval or identity")
        remaining.remove(sample)
        events.extend(((start, 1), (end, -1)))
    if remaining:
        raise ValueError("missing sample intervals")
    active = peak = 0
    # Half-open intervals. Release a slot before admitting another at the same time.
    for _, change in sorted(events):
        active += change
        peak = max(active, peak)
    return peak
