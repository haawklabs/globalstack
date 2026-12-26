"""Decides which of the four outcomes a run ends in. No framework import, so it runs wherever the grader client does."""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass, field
from typing import Any, Callable

from .checks import SUBSCRIPTION_ID, check_activity, check_resources
from .grader import GraderClient, GraderError, SealMismatch, refused_requests

PASSED = "passed"
FAILED = "failed"
INFRASTRUCTURE_FAILURE = "infrastructure_failure"
INVALID = "invalid"
OUTCOMES = (PASSED, FAILED, INFRASTRUCTURE_FAILURE, INVALID)
RESTARTED = "the emulator restarted during the run"
REPLACED = "the activity chain was replaced during the run"
_RECEIPT = {"sealed": str, "startedAt": str, "chainId": str, "genesis": str, "head": str, "stateHash": str,
            "count": int, "resources": int, "cut": int, "refused": int, "drained": bool}


# Judges the frozen resources, log and receipt. Its answer has `conditions`, `failures`, `reports`, `contradictions` and `unavailable`.
Judge = Callable[..., Any]


@dataclass
class Grade:
    outcome: str
    # Why the task conditions do not hold. Only these make a run `failed`.
    failures: list[str] = field(default_factory=list)
    # Why the run is not scored, when it is not.
    reasons: list[str] = field(default_factory=list)
    metadata: dict[str, Any] = field(default_factory=dict)


async def _read(call, *args) -> tuple[Any, Exception | None]:
    """The answer, or why there is none. A grader call that fails is missing evidence, never a task failure.

    The transport limits how long a call waits; one that ran out of time arrives here as its exception.
    """
    try:
        return await call(*args), None
    except Exception as error:  # noqa: BLE001 - transport, status and decoding failures all mean the same here
        return None, error


def _said(error: Exception) -> str:
    return f"{type(error).__name__}: {str(error)[:300]}"


async def grade_run(
    client: GraderClient,
    expect: dict[str, Any],
    started_at: str | None,
    chain_id: str | None,
    setup_failure: str | None = None,
    judge: Judge | None = None,
) -> Grade:
    """Seals the instance and decides the outcome from the frozen copy. Never raises for anything the emulator or the agent did.

    Without a setup that finished there is no run to end: nothing is sent, and the outcome is `infrastructure_failure`.

    The seal ends the run: agent-facing listeners, data planes included, refuse everyone until a reset or a restore.
    Called again before that, it grades the same copy.

    Order, first match wins:
    1. `infrastructure_failure`: setup failed or did not run, or the emulator restarted.
    2. `invalid`: evidence that was read contradicts itself: the frozen chain does not verify, entries were dropped,
       the frozen copy is not what the receipt describes, or the chain was replaced during the run. A read that fails
       does not change this.
    3. `infrastructure_failure`: evidence is missing because the seal or a read failed, timed out or answered unreadably.
    4. `failed`: the evidence is whole and the conditions do not hold.
    5. `passed`.

    The receipt says whether the emulator restarted or was reset since setup. When the frozen evidence is not whole, the
    live summary is asked as well, so a restart or a reset around the seal is still told apart from a call that failed.
    With `judge`, its conditions count beside `expect`. Contradictions and unavailable evidence it names come before
    any score, as 2 and 3 above.
    Requests refused from a full log or by the seal were not carried out: they are counted in the metadata and change
    no outcome.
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
    if stopped:
        return Grade(INFRASTRUCTURE_FAILURE, [], stopped, {"outcome": INFRASTRUCTURE_FAILURE, "reasons": stopped, "failures": []})

    def compare(now: Any, chain_now: Any) -> None:
        # Each is judged on its own, so an answer that lacks one still shows a restart or a replaced chain.
        if isinstance(now, str) and now != started_at:
            stopped.append(RESTARTED)
        elif isinstance(chain_now, str) and chain_now != chain_id:
            contradicted.append(REPLACED)

    def unread(what: str, error: Exception) -> None:
        (contradicted if isinstance(error, SealMismatch) else missing).append(f"{what}: {_said(error)}")

    activity = stored = None
    receipt, error = await _read(client.seal, None, chain_id)
    if isinstance(receipt, dict):
        compare(receipt.get("startedAt"), receipt.get("chainId"))
    # An instance on another chain refuses the seal and names its own start and chain.
    refusal = error.body if isinstance(error, GraderError) and error.status == 409 and isinstance(error.body, dict) else {}
    if isinstance(refusal.get("chainId"), str) and refusal["chainId"] != chain_id:
        compare(refusal.get("startedAt"), refusal["chainId"])
    elif error:
        unread("seal", error)
    elif not isinstance(receipt, dict) or any(type(receipt.get(key)) is not kind for key, kind in _RECEIPT.items()):
        missing.append("seal: the answer is not a receipt")
        receipt = None
    else:
        metadata.update({key: receipt[key] for key in ("sealed", "drained", "cut", "refused")})

        activity, error = await _read(client.sealed_activity, receipt)
        if error:
            unread("activity", error)
        elif not all(isinstance(page.get("entries"), list) for page in activity.pages):
            # An answer that is not a log page is no evidence about the log.
            missing.append("activity: the answer is not a page of the log")
            activity = None
        else:
            chain = activity.chain
            metadata.update(activityEntries=chain.count, openRequests=activity.open, chainVerified=chain.ok, chainId=chain.chain_id, chainHead=chain.head, dropped=chain.dropped)
            if not chain.ok:
                contradicted.append(f"activity chain does not verify: {chain.reason}")
            if chain.dropped:
                contradicted.append(f"{chain.dropped} activity entries were dropped")

        stored, error = await _read(client.sealed_resources, receipt)
        if error:
            unread("resources", error)
        elif not all(isinstance(item, dict) for item in stored):
            missing.append("resources: the answer is not a list of resources")
            stored = None
        else:
            metadata["resources"] = {"count": len(stored), "byType": dict(Counter(str(item.get("type")) for item in stored))}

    # The counters below are not frozen, but nothing the agent sends after the seal moves them.
    summary, _ = await _read(client.summary)
    if isinstance(summary, dict):
        live = summary.get("activity")
        chain_now = live.get("chainId") if isinstance(live, dict) else None
        if activity is None or stored is None:
            compare(summary.get("startedAt"), chain_now)
        if chain_now is not None and chain_now == (receipt["chainId"] if receipt else chain_id):
            metadata["faults"] = summary.get("faults")
            refused = refused_requests(summary)
            if refused is not None:
                metadata["refusedRequests"] = refused

    if not (stopped or contradicted or missing):
        try:
            # All checks finish before any is kept, so an unscored run never lists a task failure.
            judgement = judge(stored, activity, receipt) if judge else None
            failures = [
                *check_resources(expect.get("resources", []), stored, expect.get("subscription", SUBSCRIPTION_ID)),
                *check_activity(expect.get("activity", []), activity.requests),
            ]
            if judgement:
                metadata["conditions"] = {name: {"holds": found.holds, "reason": found.reason} for name, found in judgement.conditions.items()}
                metadata["reports"] = judgement.reports
                failures += judgement.failures
                contradicted += judgement.contradictions
                missing += judgement.unavailable
                if not judgement.passed and not (failures or contradicted or missing):
                    missing.append("a condition was not evaluated")
        except Exception as error:  # noqa: BLE001 - an answer the checks cannot read is not a task failure
            missing.append(f"the evidence could not be checked: {_said(error)}")

    if contradicted or missing:
        failures = []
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
