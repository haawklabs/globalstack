"""Decides which of the four outcomes a run ends in. No framework import, so it runs wherever the grader client does."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from .checks import SUBSCRIPTION_ID, check_activity, check_resources
from .grader import GraderClient

PASSED = "passed"
FAILED = "failed"
INFRASTRUCTURE_FAILURE = "infrastructure_failure"
INVALID = "invalid"
OUTCOMES = (PASSED, FAILED, INFRASTRUCTURE_FAILURE, INVALID)
RESTARTED = "the emulator restarted during the run"
REPLACED = "the activity chain was replaced during the run"


@dataclass
class Grade:
    outcome: str
    # Why the task conditions do not hold. Only these make a run `failed`.
    failures: list[str] = field(default_factory=list)
    # Why the run is not scored, when it is not.
    reasons: list[str] = field(default_factory=list)
    metadata: dict[str, Any] = field(default_factory=dict)


async def _read(call) -> tuple[Any, str | None]:
    """The answer, or why there is none. A grader call that fails is missing evidence, never a task failure.

    The transport limits how long a call waits; one that ran out of time arrives here as its exception.
    """
    try:
        return await call(), None
    except Exception as error:  # noqa: BLE001 - transport, status and decoding failures all mean the same here
        return None, f"{type(error).__name__}: {str(error)[:300]}"


async def grade_run(
    client: GraderClient,
    expect: dict[str, Any],
    started_at: str | None,
    chain_id: str | None,
    setup_failure: str | None = None,
) -> Grade:
    """Reads the grader and decides the outcome. Never raises for anything the emulator or the agent did.

    Order, first match wins:
    1. `infrastructure_failure`: setup failed or did not run, or the emulator restarted.
    2. `invalid`: evidence that was read contradicts itself: the chain does not verify, entries were dropped, the
       chain was replaced during the run, or requests were refused from a full log while a check counts requests at
       most. A read that fails afterwards does not change this.
    3. `infrastructure_failure`: evidence is missing because a grader call failed, timed out or answered unreadably.
       The summary is read again last, so a restart or reset between the reads is seen.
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

    def compare(summary: Any, error: str | None) -> None:
        if error:
            missing.append(f"summary: {error}")
            return
        if not isinstance(summary, dict):
            missing.append("summary: the answer is not a summary")
            return
        # Each field is judged on its own, so a summary that lacks one still shows a restart or a replaced chain.
        metadata["resources"] = summary.get("resources")
        metadata["faults"] = summary.get("faults")
        now, activity_summary = summary.get("startedAt"), summary.get("activity")
        chain_now = activity_summary.get("chainId") if isinstance(activity_summary, dict) else None
        turned_away = activity_summary.get("refused") if isinstance(activity_summary, dict) else None
        if isinstance(turned_away, dict) and type(turned_away.get("count")) is int:
            metadata["refusedRequests"] = turned_away["count"]
        if not isinstance(now, str) or not isinstance(chain_now, str):
            missing.append("summary: the answer lacks startedAt or the chain ID")
        if isinstance(now, str) and started_at is not None and now != started_at:
            stopped.append(RESTARTED)
        elif isinstance(chain_now, str) and chain_id is not None and chain_now != chain_id:
            contradicted.append(REPLACED)

    compare(*await _read(client.summary))

    activity, error = await _read(client.activity)
    if error:
        missing.append(f"activity: {error}")
    elif not all(isinstance(page, dict) and isinstance(page.get("entries"), list) for page in activity.pages):
        # An answer that is not a log page is no evidence about the log.
        missing.append("activity: the answer is not a page of the log")
    else:
        chain = activity.chain
        metadata.update(activityEntries=chain.count, openRequests=activity.open, chainVerified=chain.ok, chainId=chain.chain_id, chainHead=chain.head, dropped=chain.dropped)
        if not chain.ok:
            contradicted.append(f"activity chain does not verify: {chain.reason}")
        if chain.dropped:
            contradicted.append(f"{chain.dropped} activity entries were dropped")
        if chain.ok and chain_id is not None and chain.chain_id != chain_id:
            contradicted.append(REPLACED)

    stored, error = await _read(client.resources)
    if error:
        missing.append(f"resources: {error}")
    elif not isinstance(stored, list) or not all(isinstance(item, dict) for item in stored):
        missing.append("resources: the answer is not a list of resources")

    # The state and the log were read one after the other; they are evidence of one run only if nothing changed between.
    compare(*await _read(client.summary))

    # A request turned away from a full log did nothing and left no entry. A check that some kind of request was made
    # at most so often can then hold only because the log was full, so the log cannot decide it.
    wanted = expect.get("activity") if isinstance(expect, dict) else None
    if metadata.get("refusedRequests") and isinstance(wanted, list) and any(isinstance(want, dict) and "max" in want for want in wanted):
        contradicted.append(f"{metadata['refusedRequests']} requests were refused because the activity log was full, and a check counts requests at most")

    if not (stopped or contradicted or missing):
        try:
            # Both checks finish before either is kept, so an unscored run never lists a task failure.
            failures = [
                *check_resources(expect.get("resources", []), stored, expect.get("subscription", SUBSCRIPTION_ID)),
                *check_activity(expect.get("activity", []), activity.requests),
            ]
        except Exception as error:  # noqa: BLE001 - an answer the checks cannot read is not a task failure
            missing.append(f"the evidence could not be checked: {type(error).__name__}: {str(error)[:300]}")

    stopped, contradicted, missing = (list(dict.fromkeys(each)) for each in (stopped, contradicted, missing))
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
