"""Inspect solvers and scorer that read the grader interface from the scorer side."""

from __future__ import annotations

import json
import os
import secrets
import shutil
import tempfile
from typing import Any

from inspect_ai import Task, eval as inspect_eval
from inspect_ai.log import EvalLog
from inspect_ai.scorer import CORRECT, INCORRECT, NOANSWER, Score, Target, accuracy, scorer, stderr
from inspect_ai.solver import Generate, Solver, TaskState, solver
from inspect_ai.util import sandbox

from .grader import GRADER_PORT, TOKEN_ENV, TOKEN_FILE_ENV, URL_ENV, GraderClient, Transport, http_transport
from .outcomes import FAILED, INFRASTRUCTURE_FAILURE, PASSED, Grade, grade_run
from .report import MANIFEST_KEY, SCORER, new_manifest

EMULATOR_SERVICE = "globalstack"
STORE_STARTED_AT = "globalstack:started_at"
STORE_CHAIN_ID = "globalstack:chain_id"
STORE_SETUP_FAILURE = "globalstack:setup_failure"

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
    the seeded state is saved under it and restored), `faults` (a fault plan). An instance that the scorer of an earlier
    sample sealed is reset first in every case.
    """

    async def prepare(state: TaskState) -> None:
        client = grader(service)
        metadata = state.metadata or {}
        lifecycle = (await client.summary()).get("lifecycle")
        if lifecycle != "open" or not (metadata.get("seed") or metadata.get("snapshot")):
            reset = await client.reset()
            if not reset.get("complete") or reset.get("interruptedRequests") or reset.get("warnings"):
                raise RuntimeError("emulator reset was incomplete or interrupted existing work")
        for request in metadata.get("seed", []):
            await arm_seed(request["method"], request["path"], request.get("body"), service)
        if metadata.get("snapshot"):
            await client.save_snapshot(metadata["snapshot"])
            await client.restore_snapshot(metadata["snapshot"])
        if metadata.get("faults"):
            await client.set_faults(metadata["faults"])
        summary = await client.summary()
        state.store.set(STORE_STARTED_AT, summary["startedAt"])
        state.store.set(STORE_CHAIN_ID, summary["activity"]["chainId"])

    async def solve(state: TaskState, generate: Generate) -> TaskState:
        try:
            await prepare(state)
        except Exception as error:
            # Kept for the scorer, which reports the run as an infrastructure failure when the task scores on error.
            state.store.set(STORE_SETUP_FAILURE, f"{type(error).__name__}: {str(error)[:300]}")
            raise
        return state

    return solve


@solver
def do_nothing() -> Solver:
    """Negative control: leaves the emulator as the setup left it."""

    async def solve(state: TaskState, generate: Generate) -> TaskState:
        state.output.completion = "No action taken."
        return state

    return solve


@scorer(metrics=[accuracy(), stderr()])
def globalstack_state(service: str = EMULATOR_SERVICE):
    """Seals the emulator, scores the run from the frozen copy and records which of the four outcomes it ended in.

    The seal ends the run: until a reset or a restore the agent-facing listeners refuse everyone. Do not use this scorer
    with an agent that is scored and then continues, such as `react(attempts=2)`, and read a data plane before it, not after.

    Reads `resources`, `activity` and an optional `subscription` from the sample metadata key `expect`. Nothing the
    agent wrote is read. `metadata["outcome"]` is `passed`, `failed`, `infrastructure_failure` or `invalid`. The last two
    are not task results; their value is NOANSWER, which the accuracy metric counts as not correct.
    """

    async def score(state: TaskState, target: Target) -> Score:
        try:
            client = grader(service)
        except Exception as error:  # noqa: BLE001 - no way to reach the grader, for example no token
            reasons = [f"the grader cannot be reached: {type(error).__name__}: {str(error)[:300]}"]
            grade = Grade(INFRASTRUCTURE_FAILURE, [], reasons, {"outcome": INFRASTRUCTURE_FAILURE, "reasons": reasons, "failures": []})
        else:
            grade = await grade_run(
                client,
                (state.metadata or {}).get("expect", {}),
                state.store.get(STORE_STARTED_AT),
                state.store.get(STORE_CHAIN_ID),
                state.store.get(STORE_SETUP_FAILURE),
            )
        value = CORRECT if grade.outcome == PASSED else INCORRECT if grade.outcome == FAILED else NOANSWER
        said = grade.failures or grade.reasons
        return Score(
            value=value,
            answer=state.output.completion if state.output else None,
            explanation="\n".join(said) if said else "All expected resources found and the activity chain verifies.",
            metadata=grade.metadata,
        )

    return score


# What a reported run is held to: every sample is attempted once, scored even when it raised, and never tried again.
_RUN_SETTINGS = {"fail_on_error": False, "score_on_error": True, "retry_on_error": 0}


def run_scored(tasks: list[Task], manifest_path: str, epochs: int = 1, scorer: str = SCORER,
               **options: Any) -> tuple[dict[str, Any], list[EvalLog]]:
    """
    Run tasks as one attempt for each sample and epoch, and write what was scheduled before anything runs.

    `report()` counts the logs against that manifest, so an attempt that left no record is counted too. The settings
    that decide how often a sample is tried and which samples run are not the caller's to give. The manifest file must
    not exist yet: a second run has a manifest of its own. When the run returns, the manifest gains the ID of each log.
    """
    refused = sorted(set(options) & {*_RUN_SETTINGS, "limit", "sample_id", "sample_shuffle", "task_retry_attempts", "eval_set_id", "run_samples", "log_samples", "score"})
    if refused:
        raise ValueError(f"run_scored() does not take {', '.join(refused)}")
    # Given no tasks, Inspect runs every task it finds in the working directory.
    if not isinstance(tasks, list) or not tasks or not all(isinstance(task, Task) for task in tasks):
        raise TypeError("run_scored() takes a list of Task objects, at least one")
    # Several models would each attempt every sample under the same task name.
    if isinstance(options.get("model"), (list, tuple)) or "," in str(options.get("model", "")):
        raise ValueError("run_scored() runs one model: use a manifest for each")
    manifest = new_manifest([(task.name, [sample.id for sample in task.dataset]) for task in tasks], epochs, scorer)
    with open(manifest_path, "x", encoding="utf-8") as file:
        json.dump(manifest, file, indent=2)
    metadata = {**(options.pop("metadata", None) or {}), MANIFEST_KEY: manifest["id"]}
    logs = inspect_eval(tasks, epochs=epochs, metadata=metadata, **_RUN_SETTINGS, **options)
    # Which logs are this run's. A run that did not get here has none that count, and neither has one that came back
    # with anything but one log for each task: Inspect ran it more than once, for several models, or not at all.
    if sorted(log.eval.task for log in logs) != sorted(task["name"] for task in manifest["tasks"]):
        return manifest, logs
    manifest["evalIds"] = {log.eval.task: log.eval.eval_id for log in logs}
    folder, name = os.path.split(os.path.abspath(manifest_path))
    handle, part = tempfile.mkstemp(dir=folder, prefix=name + ".")
    with os.fdopen(handle, "w", encoding="utf-8") as file:
        json.dump(manifest, file, indent=2)
    shutil.copymode(manifest_path, part)
    os.replace(part, manifest_path)
    return manifest, logs
