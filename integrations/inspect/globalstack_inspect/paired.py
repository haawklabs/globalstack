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


def assess_readbacks(cohort: Cohort, local: Results, azure: Results, *,
                     expected_digest: str, fields: frozenset[str], local_fields: dict,
                     azure_fields: dict):
    """Compare preselected scalar projections without returning values or identifiers.

    Key both dictionaries by Trial. Pin the projection schema in the evaluator
    revision. Missing observations are inconclusive, even for two failed grades.
    """
    if (not isinstance(fields, frozenset) or not fields
            or any(not isinstance(k, str) or not k.strip() for k in fields)):
        raise ValueError("expected a nonempty set of field names")
    result = assess(cohort, local, azure, expected_digest=expected_digest)
    for rows, batch in ((local_fields, local), (azure_fields, azure)):
        if not isinstance(rows, dict) or not rows.keys() <= set(batch.identities().trials):
            raise ValueError("unexpected readback")
        for row in rows.values():
            if (not isinstance(row, dict) or not row.keys() <= fields
                    or any(type(value) not in (int, str, bool) for value in row.values())):
                raise ValueError("invalid readback projection")
    compared = different = 0
    for trial in cohort.trials:
        left, right = local_fields.get(trial, {}), azure_fields.get(trial, {})
        if left.keys() != fields or right.keys() != fields:
            continue
        compared += 1
        if any(type(left[k]) is not type(right[k]) or left[k] != right[k] for k in fields):
            different += 1
    missing = len(cohort.trials) - compared
    return {**result, "accepted": result["accepted"] and missing == different == 0,
            "readbacks": {"compared": compared, "missing": missing, "different": different}}
