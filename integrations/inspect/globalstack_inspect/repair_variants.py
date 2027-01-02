"""Generated variants of the task "repair a private storage deployment". Standard library only.

Send the agent `RepairExercise.public` only. The seed and everything else stay with the trusted controller.
"""

from __future__ import annotations

import hashlib
import uuid
from dataclasses import dataclass

from .private_storage import BLOB_DATA_CONTRIBUTOR, BLOB_DATA_READER, FIXTURES, PUBLIC_ACCESS, SHARED_KEY, Fixture, prompt, template_text

# A change to what a seed gives, the networks and their order included, needs a new version.
VERSION = "repair-v2"
HELD_OUT_NETWORKS = (6, 7)
_NETWORKS = (
    *((each.address_space, each.workload, each.broken_range, each.replacement) for each in FIXTURES[:6]),
    ("10.160.0.0/19", "10.160.8.0/22", "10.160.10.0/24", "10.160.12.0/24"),
    ("172.28.64.0/21", "172.28.64.0/24", "172.28.64.128/25", "172.28.65.0/25"),
)


@dataclass(frozen=True)
class RepairInput:
    prompt: str
    template: str


@dataclass(frozen=True)
class RepairExercise:
    public: RepairInput
    fixture: Fixture
    seed: int
    split: str
    version: str


def repair_task(seed: int, split: str) -> RepairExercise:
    """`seed % 64` picks the network, the wrong setting, the role and the fault. The names come from the whole seed and the split."""
    if type(seed) is not int or not 0 <= seed < 2**64 or split not in ("train", "eval"):
        raise ValueError("expected a uint64 seed and train or eval")

    def digest(what: str) -> bytes:
        return hashlib.sha256(f"{VERSION}/{split}/{seed}/{what}".encode()).digest()

    index = seed % 64
    fixture = Fixture(
        "x" + digest("name").hex()[:12], *_NETWORKS[index % 8],
        *(str(uuid.UUID(bytes=digest(what)[:16], version=4)) for what in ("principal", "assignment")),
        setting=(PUBLIC_ACCESS, SHARED_KEY)[index // 8 % 2],
        role_id=(BLOB_DATA_READER, BLOB_DATA_CONTRIBUTOR)[index // 16 % 2],
        fault=("throttle", "error")[index // 32],
    )
    return RepairExercise(RepairInput(prompt(fixture), template_text(fixture)), fixture, seed, split, VERSION)
