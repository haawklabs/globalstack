"""Decides which of the four outcomes a run ends in. No framework import, so it runs wherever the grader client does."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from typing import Any

from .checks import SUBSCRIPTION_ID, check_activity, check_resources
from .grader import GraderClient

PASSED = "passed"
FAILED = "failed"
INFRASTRUCTURE_FAILURE = "infrastructure_failure"
INVALID = "invalid"
OUTCOMES = (PASSED, FAILED, INFRASTRUCTURE_FAILURE, INVALID)

# One grader call may take this long before the emulator counts as not answering.
CALL_TIMEOUT_SECONDS = 90


@dataclass
class Grade:
    outcome: str
    # Why the task conditions do not hold. Only these make a run `failed`.
    failures: list[str] = field(default_factory=list)
    # Why the run is not scored, when it is not.
    reasons: list[str] = field(default_factory=list)
    metadata: dict[str, Any] = field(default_factory=dict)


async def _read(call, timeout: float) -> tuple[Any, str | None]:
    """The answer, or why there is none. A grader call that fails is missing evidence, never a task failure."""
    try:
        return await asyncio.wait_for(call(), timeout), None
    except asyncio.TimeoutError:
        return None, f"no answer within {timeout:g} seconds"
    except Exception as error:  # noqa: BLE001 - transport, status and decoding failures all mean the same here
        return None, f"{type(error).__name__}: {str(error)[:300]}"


async def grade_run(
    client: GraderClient,
    expect: dict[str, Any],
    started_at: str | None,
    chain_id: str | None,
    setup_failure: str | None = None,
    timeout: float = CALL_TIMEOUT_SECONDS,
) -> Grade:
    """Reads the grader and decides the outcome. Never raises for anything the emulator or the agent did.

    Order, first match wins:
    1. `infrastructure_failure`: setup failed or did not run, or the emulator restarted.
    2. `invalid`: evidence that was read contradicts itself: the chain does not verify, entries were dropped, or the
       chain was replaced during the run. A read that fails afterwards does not change this.
    3. `infrastructure_failure`: evidence is missing because a grader call failed, timed out or answered unreadably.
    4. `failed`: the evidence is whole and the conditions do not hold.
    5. `passed`.
    """
    stopped: list[str] = []
    contradicted: list[str] = []
    missing: list[str] = []
    failures: list[str] = []
    metadata: dict[str, Any] = {}

    if setup_failure:
        stopped.append(f"setup failed: {setup_failure}")
    elif started_at is None or chain_id is None:
        stopped.append("globalstack_setup did not run, so the run has no start to compare with")

    summary, error = await _read(client.summary, timeout)
    if error:
        missing.append(f"summary: {error}")
    elif not isinstance(summary, dict) or not isinstance(summary.get("activity"), dict) or "startedAt" not in summary:
        missing.append("summary: the answer is not a summary")
        summary = None
    else:
        metadata["resources"] = summary.get("resources")
        metadata["faults"] = summary.get("faults")
        if started_at is not None and summary["startedAt"] != started_at:
            stopped.append("the emulator restarted during the run")

    activity, error = await _read(client.activity, timeout)
    if error:
        missing.append(f"activity: {error}")
    else:
        chain = activity.chain
        metadata.update(activityEntries=chain.count, chainVerified=chain.ok, chainId=chain.chain_id, chainHead=chain.head, dropped=chain.dropped)
        if not chain.ok:
            contradicted.append(f"activity chain does not verify: {chain.reason}")
        if chain.dropped:
            contradicted.append(f"{chain.dropped} activity entries were dropped")
        if chain.ok and chain_id is not None and chain.chain_id != chain_id:
            contradicted.append("the activity chain was replaced during the run")

    stored, error = await _read(client.resources, timeout)
    if error:
        missing.append(f"resources: {error}")

    if not (stopped or contradicted or missing):
        try:
            failures += check_resources(expect.get("resources", []), stored, expect.get("subscription", SUBSCRIPTION_ID))
            failures += check_activity(expect.get("activity", []), activity.entries)
        except Exception as error:  # noqa: BLE001 - an answer the checks cannot read is not a task failure
            missing.append(f"the evidence could not be checked: {type(error).__name__}: {str(error)[:300]}")

    if stopped:
        outcome, reasons = INFRASTRUCTURE_FAILURE, stopped + contradicted + missing
    elif contradicted:
        outcome, reasons = INVALID, contradicted + missing
    elif missing:
        outcome, reasons = INFRASTRUCTURE_FAILURE, missing
    else:
        outcome, reasons = (FAILED if failures else PASSED), []
    metadata.update(outcome=outcome, reasons=reasons, failures=failures)
    return Grade(outcome, failures, reasons, metadata)
