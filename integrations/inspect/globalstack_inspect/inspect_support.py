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

from .container_call import ARM_CALL, GRADER_CALL, ContainerCallError, Unread, container_call
from .grader import GRADER_PORT, TOKEN_ENV, TOKEN_FILE_ENV, URL_ENV, GraderClient, Transport, http_transport
from .outcomes import FAILED, INFRASTRUCTURE_FAILURE, PASSED, Grade, Judge, grade_run
from .preparation import prepare_instance
from .report import MANIFEST_KEY, SCORER, new_manifest

EMULATOR_SERVICE = "globalstack"
STORE_STARTED_AT = "globalstack:started_at"
STORE_CHAIN_ID = "globalstack:chain_id"
STORE_SETUP_FAILURE = "globalstack:setup_failure"


def ensure_grader_token() -> None:
    """Gives this run a new token when none is set. Call it before the sandbox starts."""
    if not os.environ.get(TOKEN_ENV) and os.environ.get(TOKEN_FILE_ENV):
        with open(os.environ[TOKEN_FILE_ENV], encoding="utf-8") as handle:
            os.environ[TOKEN_ENV] = handle.read().strip()
    if not os.environ.get(TOKEN_ENV):
        os.environ[TOKEN_ENV] = secrets.token_hex(32)


async def _node(service: str, script: str, args: list[str]) -> tuple[int, Any]:
    async def run(arguments: list[str]) -> str:
        # Inspect may run a call that timed out again. Only a read may be sent twice.
        result = await sandbox(service).exec(["node", "--input-type=module", "-e", script, *arguments], timeout=60, timeout_retry=args[0] == "GET")
        if not result.success:
            raise RuntimeError(f"call inside the {service} container failed: {result.stderr[:500]}")
        return result.stdout

    return await container_call(run, *args)


def sandbox_transport(service: str = EMULATOR_SERVICE, port: int = GRADER_PORT) -> Transport:
    """Calls the grader on loopback inside the emulator container. Reads an answer of up to 256 MiB, in pieces when it is large."""

    async def send(method: str, path: str, body: Any = None) -> tuple[int, Any]:
        return await _node(service, GRADER_CALL, [method, path, str(port), "" if body is None else json.dumps(body)])

    return send


def grader(service: str = EMULATOR_SERVICE) -> GraderClient:
    """Direct HTTP when GLOBALSTACK_GRADER_URL is set, otherwise through the emulator container."""
    if os.environ.get(URL_ENV):
        return GraderClient(http_transport())
    return GraderClient(sandbox_transport(service))


class SeedRefused(RuntimeError):
    """The management API answered a seed request with an error status."""

    def __init__(self, message: str, status: int):
        super().__init__(message)
        self.status = status


async def arm_seed(method: str, path: str, body: Any = None, service: str = EMULATOR_SERVICE, replay_key: str = "") -> Any:
    """Sends one management request from inside the emulator container, to prepare a task.

    `replay_key` is the `replayKey` of a restore with `replay=True`, which refuses requests without it.
    A PUT or PATCH is sent once. When its answer is too large to bring back, the resource is read with a GET instead.
    """
    status, parsed = await _node(service, ARM_CALL, [method, path, "" if body is None else json.dumps(body), replay_key])
    if status >= 300:
        raise SeedRefused(f"seed {method} {path} answered {status}: {json.dumps(parsed)[:300]}", status)
    if isinstance(parsed, Unread):
        if method not in ("PUT", "PATCH"):
            raise ContainerCallError(f"seed {method} {path} was carried out, but its answer is too large to read")
        return await arm_seed("GET", path, service=service, replay_key=replay_key)
    return parsed


@solver
def globalstack_setup(service: str = EMULATOR_SERVICE) -> Solver:
    """Prepares the emulator for a sample from its metadata and records the chain to compare when scoring.

    Metadata keys, all optional: `seed` (management requests as `{method, path, body}`), `snapshot` (a name:
    the seeded state is saved under it and restored), `faults` (a fault plan). The emulator is reset first in every case,
    so nothing prepared before this solver stays, and samples that run at the same time must not share one.
    """

    async def prepare(state: TaskState) -> None:
        async def seed(method: str, path: str, body: Any) -> None:
            await arm_seed(method, path, body, service)

        started_at, chain_id = await prepare_instance(grader(service), state.metadata or {}, seed)
        state.store.set(STORE_STARTED_AT, started_at)
        state.store.set(STORE_CHAIN_ID, chain_id)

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


async def grade_state(state: TaskState, service: str = EMULATOR_SERVICE, judge: Judge | None = None) -> Score:
    """What `globalstack_state` scores, with the conditions of `judge` beside those in the sample's `expect`."""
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
            judge,
        )
    value = CORRECT if grade.outcome == PASSED else INCORRECT if grade.outcome == FAILED else NOANSWER
    said = grade.failures or grade.reasons
    return Score(
        value=value,
        answer=state.output.completion if state.output else None,
        explanation="\n".join(said) if said else "All expected resources found and the activity chain verifies.",
        metadata=grade.metadata,
    )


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
        return await grade_state(state, service)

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
