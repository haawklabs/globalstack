"""Inspect integration for the GlobalStack grader interface."""

from .checks import SUBSCRIPTION_ID, check_activity, check_resources
from .grader import (
    Activity,
    ChainCheck,
    GraderClient,
    GraderError,
    canonical_json,
    entry_hash,
    genesis_hash,
    grader_token,
    http_transport,
    verify_chain,
)
from .outcomes import FAILED, INFRASTRUCTURE_FAILURE, INVALID, OUTCOMES, PASSED, Grade, grade_run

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
    "canonical_json",
    "check_activity",
    "check_resources",
    "entry_hash",
    "genesis_hash",
    "grader_token",
    "http_transport",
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
        sandbox_transport,
    )

    __all__ += [
        "arm_seed",
        "do_nothing",
        "ensure_grader_token",
        "globalstack_setup",
        "globalstack_state",
        "grader",
        "sandbox_transport",
    ]
except ModuleNotFoundError as error:
    if error.name is None or not error.name.startswith("inspect_ai"):
        raise
