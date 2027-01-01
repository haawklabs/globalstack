"""Settings and record file access shared with the isolated policy."""

import os
from pathlib import Path

PROTOCOL = {
    "seeds": [0, 1, 2], "arms": ["reward", "shuffled"], "episodes": 1280, "batch": 16, "baselineDecay": 0.9, "entropy": 0.2,
    "trainNetworks": [0, 1, 2, 3, 4, 5], "heldOutNetworks": [6, 7], "evaluationVariations": 4,
    # Training episodes without a reward that a run may have. With more, the report gives no verdict. Evaluation may have none.
    "maxExcluded": 12,
    "threads": 3, "episodeSeconds": 120, "runHours": 8, "maxTokens": 384, "targets": ["q_proj", "v_proj"], "rank": 8, "alpha": 16,
    "learningRate": 0.001, "gradientLimit": 1.0,
    # What the policy answers with, one token each. repair_episode gives each its repair.
    "answers": ["public", "key", "none", "owner"],
}

def validate(protocol: dict) -> None:
    """Refuses a protocol from which no schedule can be made, so that a damaged plan ends and does not run for ever."""
    def whole(value, low: int, high: int) -> bool:
        return type(value) is int and low <= value <= high

    def several(values, high: int) -> bool:
        return type(values) is list and bool(values) and all(whole(each, 0, high) for each in values) and len(set(values)) == len(values)

    train, held_out = protocol.get("trainNetworks"), protocol.get("heldOutNetworks")
    if not (several(train, 7) and several(held_out, 7) and not set(train) & set(held_out) and several(protocol.get("seeds"), 2**32)
            and whole(protocol.get("episodes"), 1, 100_000) and whole(protocol.get("batch"), 1, 100_000)
            and whole(protocol.get("evaluationVariations"), 1, 64) and protocol.get("arms") == PROTOCOL["arms"]):
        # Arms and seeds also name the files of a record.
        raise ValueError("the protocol is damaged: arms, networks, seeds, episodes, batch or variations")
    # Whoever sees a result on a held-out network before the experiment has spent it.
    if protocol != PROTOCOL and set(train + held_out) & set(PROTOCOL["heldOutNetworks"]):
        raise ValueError(f"the networks {PROTOCOL['heldOutNetworks']} are only for the experiment itself")

def record_file(path: Path, mode: str = "r"):
    return open(path, mode, encoding=None if "b" in mode else "utf-8",
                opener=lambda name, flags: os.open(name, flags | os.O_NOFOLLOW, 0o600))

def most_probable(probabilities: list) -> int:
    """The greedy choice. Of equal answers the first."""
    return max(range(len(probabilities)), key=probabilities.__getitem__)


# Only to show that the whole path works. It can give no verdict.
SMOKE = {**PROTOCOL, "seeds": [0], "episodes": 16, "evaluationVariations": 1, "trainNetworks": [0, 1, 2, 3], "heldOutNetworks": [4, 5]}
SUCCESS_RULE = (
    "On the fixed evaluation schedule, every reward seed must beat the untrained policy, its shuffled control and "
    "the best fixed answer (50%). The comparison is descriptive."
)
