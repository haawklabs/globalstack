"""Inspect integration for the GlobalStack grader interface."""

from .grader import (
    Activity,
    ChainCheck,
    GraderClient,
    GraderError,
    entry_hash,
    genesis_hash,
    grader_token,
    http_transport,
    verify_chain,
)

__all__ = [
    "Activity",
    "ChainCheck",
    "GraderClient",
    "GraderError",
    "entry_hash",
    "genesis_hash",
    "grader_token",
    "http_transport",
    "verify_chain",
]

try:
    from .inspect_support import (
        SUBSCRIPTION_ID,
        arm_seed,
        check_activity,
        check_resources,
        do_nothing,
        ensure_grader_token,
        globalstack_setup,
        globalstack_state,
        grader,
        sandbox_transport,
    )

    __all__ += [
        "SUBSCRIPTION_ID",
        "arm_seed",
        "check_activity",
        "check_resources",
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
