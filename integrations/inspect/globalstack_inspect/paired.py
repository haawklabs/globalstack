"""Offline agreement gate for independently graded trials.

Freeze a Cohort before collecting results and retain its digest separately.
Give assess() a Results object per environment using the evaluator revision
recorded by that runner. Inspect accepted before promoting an evaluation.
A missing trial suppresses rates. Invalid identities or revisions raise
ValueError. Agreement only describes these inputs and this evaluator.
"""

from dataclasses import dataclass

from .cohort import Batch, Cohort, Trial
from .verdicts import Verdict, compare


@dataclass(frozen=True)
class Results:
    evaluator: str
    rows: tuple[Verdict, ...]

    def identities(self):
        return Batch(self.evaluator, tuple(
            Trial(row.task, row.seed, row.artifact_sha256) for row in self.rows
        ))


def assess(cohort: Cohort, local: Results, azure: Results, *, expected_digest: str):
    """Require complete, conclusive agreement with both Azure outcomes represented."""
    coverage = cohort.coverage(local.identities(), azure.identities(),
                               expected_digest=expected_digest)
    if not coverage["complete"]:
        return {"accepted": False, "coverage": coverage, "agreement": None}
    agreement = compare(local.rows, azure.rows)
    pairs = agreement["pairs_local_then_azure"]
    accepted = (agreement["conclusive"] == coverage["selected"]
                and agreement["false_passes"] == agreement["false_rejections"] == 0
                and "pass/pass" in pairs and "fail/fail" in pairs)
    return {"accepted": accepted, "coverage": coverage, "agreement": agreement}
