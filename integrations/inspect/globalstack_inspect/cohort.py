"""Offline selection checks for paired evaluation. No network or credential access."""

from dataclasses import dataclass
import hashlib
import json
import re


@dataclass(frozen=True, order=True)
class Trial:
    task: str  # versioned task identifier
    seed: int
    artifact_sha256: str


@dataclass(frozen=True)
class Batch:
    evaluator: str
    trials: tuple[Trial, ...]


def _keys(trials):
    result = set()
    for trial in trials:
        if (not isinstance(trial, Trial) or not isinstance(trial.task, str)
                or not trial.task.strip() or trial.task != trial.task.strip()
                or type(trial.seed) is not int or not 0 <= trial.seed < 2**64
                or not isinstance(trial.artifact_sha256, str)
                or not re.fullmatch("[0-9a-f]{64}", trial.artifact_sha256)):
            raise ValueError("invalid trial identity")
        if trial in result:
            raise ValueError("duplicate trial")
        result.add(trial)
    return frozenset(result)


@dataclass(frozen=True)
class Cohort:
    evaluator: str
    trials: frozenset[Trial]

    def __post_init__(self):
        if not isinstance(self.evaluator, str) or not self.evaluator.strip():
            raise ValueError("missing evaluator revision")
        if not isinstance(self.trials, frozenset) or not self.trials:
            raise ValueError("expected immutable nonempty cohort")
        _keys(self.trials)

    @classmethod
    def freeze(cls, evaluator, selected, *, development):
        """Reject reused task seeds even when the submitted file changes."""
        chosen, known = _keys(selected), _keys(development)
        seen = {(t.task, t.seed) for t in known}
        if any((t.task, t.seed) in seen for t in chosen):
            raise ValueError("development task in evaluation cohort")
        return cls(evaluator, chosen)

    def digest(self):
        rows = [[t.task, t.seed, t.artifact_sha256] for t in sorted(self.trials)]
        data = json.dumps(["cohort-v1", self.evaluator, rows], separators=(",", ":"))
        return hashlib.sha256(data.encode()).hexdigest()

    def coverage(self, local: Batch, azure: Batch, *, expected_digest: str):
        """Check a separately retained pin. Coverage alone cannot establish agreement."""
        if self.digest() != expected_digest:
            raise ValueError("cohort changed")
        if local.evaluator != self.evaluator or azure.evaluator != self.evaluator:
            raise ValueError("evaluator mismatch")
        left, right = _keys(local.trials), _keys(azure.trials)
        if (left | right) - self.trials:
            raise ValueError("unexpected trial")
        return {
            "selected": len(self.trials),
            "paired": len(left & right),
            "local_only": len(left - right),
            "azure_only": len(right - left),
            "missing_both": len(self.trials - (left | right)),
            "complete": left == right == self.trials,
        }
