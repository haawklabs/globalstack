"""Inspect solvers and scorer that read the grader interface from the scorer side."""

from __future__ import annotations

import json
import os
import secrets
from typing import Any

from inspect_ai.scorer import CORRECT, INCORRECT, Score, Target, accuracy, scorer, stderr
from inspect_ai.solver import Generate, Solver, TaskState, solver
from inspect_ai.util import sandbox

from .grader import GRADER_PORT, TOKEN_ENV, TOKEN_FILE_ENV, URL_ENV, GraderClient, Transport, http_transport

EMULATOR_SERVICE = "globalstack"
SUBSCRIPTION_ID = "00000000-0000-0000-0000-000000000000"
STORE_STARTED_AT = "globalstack:started_at"
STORE_CHAIN_ID = "globalstack:chain_id"

# Runs inside the emulator container, which holds the token in its own environment.
_GRADER_CALL = """
const [method, path, port, body] = process.argv.slice(1);
const headers = { authorization: `Bearer ${process.env.GLOBALSTACK_GRADER_TOKEN}` };
if (body) headers['content-type'] = 'application/json';
const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body: body || undefined });
process.stdout.write(JSON.stringify({ status: response.status, body: await response.text() }));
"""

_ARM_CALL = """
const [method, path, body] = process.argv.slice(1);
const port = process.env.GLOBALSTACK_ARM_PORT || 4770;
const headers = { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' };
const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body: body || undefined });
process.stdout.write(JSON.stringify({ status: response.status, body: await response.text() }));
"""


def ensure_grader_token() -> None:
    """Gives this run a new token when none is set. Call it before the sandbox starts."""
    if not os.environ.get(TOKEN_ENV) and os.environ.get(TOKEN_FILE_ENV):
        with open(os.environ[TOKEN_FILE_ENV], encoding="utf-8") as handle:
            os.environ[TOKEN_ENV] = handle.read().strip()
    if not os.environ.get(TOKEN_ENV):
        os.environ[TOKEN_ENV] = secrets.token_hex(32)


async def _node(service: str, script: str, args: list[str]) -> tuple[int, Any]:
    result = await sandbox(service).exec(["node", "--input-type=module", "-e", script, *args], timeout=60)
    if not result.success:
        raise RuntimeError(f"call inside the {service} container failed: {result.stderr[:500]}")
    answer = json.loads(result.stdout)
    try:
        return answer["status"], json.loads(answer["body"])
    except ValueError:
        return answer["status"], {"raw": answer["body"]}


def sandbox_transport(service: str = EMULATOR_SERVICE, port: int = GRADER_PORT) -> Transport:
    """Calls the grader on loopback inside the emulator container."""

    async def send(method: str, path: str, body: Any = None) -> tuple[int, Any]:
        return await _node(service, _GRADER_CALL, [method, path, str(port), "" if body is None else json.dumps(body)])

    return send


def grader(service: str = EMULATOR_SERVICE) -> GraderClient:
    """Direct HTTP when GLOBALSTACK_GRADER_URL is set, otherwise through the emulator container."""
    if os.environ.get(URL_ENV):
        return GraderClient(http_transport())
    return GraderClient(sandbox_transport(service))


async def arm_seed(method: str, path: str, body: Any = None, service: str = EMULATOR_SERVICE) -> Any:
    """Sends one management request from inside the emulator container, to prepare a task."""
    status, parsed = await _node(service, _ARM_CALL, [method, path, "" if body is None else json.dumps(body)])
    if status >= 300:
        raise RuntimeError(f"seed {method} {path} answered {status}: {json.dumps(parsed)[:300]}")
    return parsed


@solver
def globalstack_setup(service: str = EMULATOR_SERVICE) -> Solver:
    """Prepares the emulator for a sample from its metadata and records the chain to compare when scoring.

    Metadata keys, all optional: `seed` (management requests as `{method, path, body}`), `snapshot` (a name:
    the seeded state is saved under it and restored), `faults` (a fault plan).
    """

    async def solve(state: TaskState, generate: Generate) -> TaskState:
        client = grader(service)
        metadata = state.metadata or {}
        for request in metadata.get("seed", []):
            await arm_seed(request["method"], request["path"], request.get("body"), service)
        if metadata.get("snapshot"):
            await client.save_snapshot(metadata["snapshot"])
            await client.restore_snapshot(metadata["snapshot"])
        elif not metadata.get("seed"):
            await client.reset()
        if metadata.get("faults"):
            await client.set_faults(metadata["faults"])
        summary = await client.summary()
        state.store.set(STORE_STARTED_AT, summary["startedAt"])
        state.store.set(STORE_CHAIN_ID, summary["activity"]["chainId"])
        return state

    return solve


@solver
def do_nothing() -> Solver:
    """Negative control: leaves the emulator as the setup left it."""

    async def solve(state: TaskState, generate: Generate) -> TaskState:
        state.output.completion = "No action taken."
        return state

    return solve


def _lookup(value: Any, dotted: str) -> Any:
    for part in dotted.split("."):
        if not isinstance(value, dict) or part not in value:
            return None
        value = value[part]
    return value


def _resource_group(resource_id: str) -> str | None:
    parts = resource_id.split("/")
    lowered = [part.lower() for part in parts]
    return parts[lowered.index("resourcegroups") + 1] if "resourcegroups" in lowered else None


def _same(left: Any, right: Any) -> bool:
    return isinstance(left, str) and isinstance(right, str) and left.lower() == right.lower()


def check_resources(expected: list[dict[str, Any]], stored: list[dict[str, Any]]) -> list[str]:
    """Returns one line per expectation that the stored resources do not meet."""
    failures = []
    for want in expected:
        label = f"{want['type']} {want['name']}"
        found = [
            item
            for item in stored
            if _same(item.get("type"), want["type"])
            and _same(item.get("name"), want["name"])
            and ("resourceGroup" not in want or _same(_resource_group(item.get("id", "")), want["resourceGroup"]))
        ]
        if want.get("absent"):
            if found:
                failures.append(f"{label} exists but must not")
            continue
        if not found:
            failures.append(f"{label} not found")
            continue
        for path, value in want.get("properties", {}).items():
            actual = _lookup(found[0], path)
            if actual != value:
                failures.append(f"{label}: {path} is {json.dumps(actual)}, expected {json.dumps(value)}")
    return failures


def check_activity(expected: list[dict[str, Any]], entries: list[dict[str, Any]]) -> list[str]:
    failures = []
    for want in expected:
        def matches(entry: dict[str, Any]) -> bool:
            return (
                ("listener" not in want or entry.get("listener") == want["listener"])
                and ("method" not in want or entry.get("method") == want["method"])
                and ("status" not in want or entry.get("status") == want["status"])
                and ("operation" not in want or _same(entry.get("operation"), want["operation"]))
                and ("pathContains" not in want or want["pathContains"].lower() in entry.get("path", "").lower())
                and ("faultRule" not in want or any(f.get("rule") == want["faultRule"] for f in entry.get("faults", [])))
            )

        count = sum(1 for entry in entries if matches(entry))
        criteria = {key: value for key, value in want.items() if key not in ("min", "max")}
        if count < want.get("min", 1):
            failures.append(f"activity: {count} entries match {json.dumps(criteria)}, expected at least {want.get('min', 1)}")
        if "max" in want and count > want["max"]:
            failures.append(f"activity: {count} entries match {json.dumps(criteria)}, expected at most {want['max']}")
    return failures


@scorer(metrics=[accuracy(), stderr()])
def globalstack_state(service: str = EMULATOR_SERVICE):
    """Correct when the emulator holds the expected resources and its activity log is an intact chain.

    Reads `resources` and `activity` from the sample metadata key `expect`. Nothing the agent wrote is read.
    """

    async def score(state: TaskState, target: Target) -> Score:
        client = grader(service)
        expect = (state.metadata or {}).get("expect", {})
        failures: list[str] = []

        summary = await client.summary()
        stored = await client.resources()
        activity = await client.activity()

        failures += check_resources(expect.get("resources", []), stored)
        failures += check_activity(expect.get("activity", []), activity.entries)
        if not activity.chain.ok:
            failures.append(f"activity chain does not verify: {activity.chain.reason}")
        if activity.chain.dropped:
            failures.append(f"{activity.chain.dropped} activity entries were dropped")

        started_at = state.store.get(STORE_STARTED_AT)
        chain_id = state.store.get(STORE_CHAIN_ID)
        if started_at is None:
            failures.append("globalstack_setup did not run, so a restart cannot be ruled out")
        elif summary["startedAt"] != started_at or activity.chain.chain_id != chain_id:
            failures.append("the emulator was restarted or reset during the sample")

        return Score(
            value=INCORRECT if failures else CORRECT,
            answer=state.output.completion if state.output else None,
            explanation="\n".join(failures) if failures else "All expected resources found and the activity chain verifies.",
            metadata={
                "failures": failures,
                "resources": summary["resources"],
                "activityEntries": activity.chain.count,
                "chainVerified": activity.chain.ok,
                "chainId": activity.chain.chain_id,
                "chainHead": activity.chain.head,
                "faults": summary.get("faults"),
            },
        )

    return score
