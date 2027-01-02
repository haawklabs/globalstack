"""Starts an emulator process of its own on loopback for a trusted local controller. Standard library only."""

from __future__ import annotations

import os
import random
import re
import socket
from pathlib import Path

APP = Path(__file__).resolve().parents[3] / "apps" / "emulator"


def free_ports(count, avoid=()):
    # Below the range that Linux gives to outgoing connections and to port 0, where another process could take one before the emulator does.
    start = 20000 + 2400 * int(os.environ.get("GLOBALSTACK_TEST_WORKER", "0"))
    found = []
    for port in random.sample(range(start, start + 2400), 2400):
        if port in avoid:
            continue
        with socket.socket() as probe:
            try:
                probe.bind(("127.0.0.1", port))
            except OSError:
                continue
            found.append(port)
            if len(found) == count:
                return found
    raise RuntimeError("no free ports for the emulator")


def listener_ports(*more, avoid=()):
    """The environment that gives every listener a port of its own. A reset closes some of them and opens them again.
    SQL and Redis stay off because they need Docker workloads."""
    names = sorted({*re.findall(r"GLOBALSTACK_\w+_PORT", (APP / "endpoints.mjs").read_text("utf-8")), *more})
    return dict(zip(names, map(str, free_ports(len(names), avoid)))) | {"GLOBALSTACK_SQL_PORT": "off", "GLOBALSTACK_REDIS_PORT": "off"}
