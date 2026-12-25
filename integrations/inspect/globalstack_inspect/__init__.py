"""Inspect integration for the GlobalStack grader interface."""

from .checks import SUBSCRIPTION_ID, check_activity, check_resources
from .grader import (
    Activity,
    ChainCheck,
    GraderClient,
    GraderError,
    SealMismatch,
    canonical_json,
    entry_hash,
    genesis_hash,
    grader_token,
    http_transport,
    refused_requests,
    require_none_refused,
    verify_chain,
)
from .outcomes import FAILED, INFRASTRUCTURE_FAILURE, INVALID, OUTCOMES, PASSED, Grade, grade_run
from .report import ReportError, new_manifest, read_log, report

__all__ = [
    "FAILED",
    "INFRASTRUCTURE_FAILURE",
    "INVALID",
    "OUTCOMES",
    "PASSED",
    "Grade",
    "grade_run",
    "SUBSCRIPTION_ID",
    "Activity",
    "ChainCheck",
    "GraderClient",
    "GraderError",
    "SealMismatch",
    "canonical_json",
    "check_activity",
    "check_resources",
    "entry_hash",
    "genesis_hash",
    "grader_token",
    "http_transport",
    "ReportError",
    "new_manifest",
    "read_log",
    "refused_requests",
    "require_none_refused",
    "report",
    "verify_chain",
]

try:
    from .inspect_support import (
        arm_seed,
        do_nothing,
        ensure_grader_token,
        globalstack_setup,
        globalstack_state,
        grader,
        run_scored,
        sandbox_transport,
    )

    __all__ += [
        "arm_seed",
        "do_nothing",
        "ensure_grader_token",
        "globalstack_setup",
        "globalstack_state",
        "grader",
        "run_scored",
        "sandbox_transport",
    ]
except ModuleNotFoundError as error:
    if error.name is None or not error.name.startswith("inspect_ai"):
        raise
