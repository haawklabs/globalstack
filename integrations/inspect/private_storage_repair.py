"""Task: repair a private storage deployment. Also the runner that schedules samples, runs each in containers of its own and reports.

    python private_storage_repair.py schedule RUN MODEL MAX_TOKENS EFFORT [EPOCHS]
    python private_storage_repair.py schedule RUN agent FILE [EPOCHS]
    python private_storage_repair.py schedule RUN controls
    python private_storage_repair.py schedule-pair RUN controls | agent FILE [EPOCHS] | MODEL MAX_TOKENS EFFORT [EPOCHS]
    python private_storage_repair.py run RUN
    python private_storage_repair.py report RUN [CONTROLS_RUN]
    python private_storage_repair.py regrade RUN

MAX_TOKENS limits the output of one model call. EFFORT is the reasoning effort, or - for a model that has none.
FILE is a Python file that brings its own agent, see docs/evaluation/inspect.md.
"""

import asyncio
import errno
import functools
import hashlib
import json
import os
import platform
import re
import signal
import subprocess
import sys
from dataclasses import asdict
from importlib.metadata import distributions
from pathlib import Path
from types import ModuleType

from dotenv import find_dotenv, load_dotenv
from inspect_ai import Task, eval as inspect_eval
from inspect_ai.agent import react
from inspect_ai.dataset import Sample
from inspect_ai.log import transcript
from inspect_ai.model import GenerateConfig, get_model
from inspect_ai.scorer import Score, accuracy, scorer, stderr
from inspect_ai.solver import Solver, solver
from inspect_ai.tool import Tool, ToolError, bash, tool
from inspect_ai.util import sandbox

from globalstack_inspect import arm_seed, ensure_grader_token, grader, private_storage
from globalstack_inspect import private_storage_authority as authority, private_storage_authority_controls as controls_pair
from globalstack_inspect.grader import URL_ENV, grader_token
from globalstack_inspect.inspect_support import STORE_CHAIN_ID, STORE_SETUP_FAILURE, STORE_STARTED_AT, grade_state
from globalstack_inspect.private_storage import FIXTURES, LIMITS, template_text
from globalstack_inspect.private_storage_controls import EMULATOR_KILLED, RUNNER_KILLED, control_script
from globalstack_inspect.private_storage_oracle import CONTRACT
from globalstack_inspect.private_storage_runs import (
    EPOCHS, READ_REQUEST, attempt_name, claim, end_record, evidence_path, failed_handlers, finish, judge_evidence, manifest_sha256,
    project_path, prompt, read_manifest, regrade, render, report, results, runner, schedule, started, too_many_unscored, write_evidence,
)
from globalstack_inspect.private_storage_setup import SNAPSHOT, prepare_run
from globalstack_inspect.report import MANIFEST_KEY, ReportError

HERE = Path(__file__).resolve().parent
SANDBOX = ("docker", str(HERE / "compose.yaml"))
SERVICE = "globalstack"
PROFILE = "private-storage"
IMAGES = {"GLOBALSTACK_IMAGE": "globalstack:local", "GLOBALSTACK_INSPECT_AGENT_IMAGE": "globalstack-inspect-agent:local"}
STORE_BASELINE, STORE_CONTAINER, STORE_IMAGES = "globalstack:baseline", "globalstack:container", "globalstack:images"


def _docker(*args: str, stderr: int = subprocess.PIPE) -> str:
    return subprocess.run(["docker", *args], stdout=subprocess.PIPE, stderr=stderr, text=True, timeout=60, check=True).stdout.strip()


def _fixture(state) -> private_storage.Fixture:
    return next(each for each in FIXTURES if each.stem == state.metadata["fixture"])


@solver
def prepare(project: str) -> Solver:
    async def solve(state, generate):
        try:
            containers = [(await each.connection()).container for each in (sandbox(SERVICE), sandbox())]
            state.store.set(STORE_CONTAINER, containers[0])
            found = [json.loads(await asyncio.to_thread(_docker, "inspect", each))[0] for each in containers]
            state.store.set(STORE_IMAGES, {name: each["Image"] for name, each in zip(IMAGES, found)})
            client = grader(SERVICE)
            summary = await client.summary()
            if summary.get("profile") != PROFILE:
                raise RuntimeError(f"the emulator runs the profile {summary.get('profile')}, expected {PROFILE}")
            # Every setup leaves this snapshot, and no reset removes it.
            if any(each["name"] == SNAPSHOT for each in await client.snapshots()):
                raise RuntimeError("the emulator has served another sample")
            baseline = await prepare_run(client, _fixture(state), functools.partial(arm_seed, service=SERVICE))
            state.store.set(STORE_BASELINE, asdict(baseline))
            state.store.set(STORE_STARTED_AT, baseline.started_at)
            state.store.set(STORE_CHAIN_ID, baseline.chain_id)
            Path(project).write_text(found[0]["Config"]["Labels"]["com.docker.compose.project"], "utf-8")
        except Exception as error:
            state.store.set(STORE_SETUP_FAILURE, f"{type(error).__name__}: {str(error)[:300]}")
            raise
        return state

    return solve


async def _death(container: str | None, last_activity: str | None) -> dict | None:
    """How the emulator's container ended, as Docker tells it, or None when it runs or cannot be asked."""
    if not container:
        return None
    try:
        state = json.loads(await asyncio.to_thread(_docker, "inspect", "--format", "{{json .State}}", container))
        if state["Running"]:
            return None
        log = await asyncio.to_thread(_docker, "logs", "--tail", "20", container, stderr=subprocess.STDOUT)
    except (OSError, subprocess.SubprocessError, ValueError, KeyError):
        return None
    code = state["ExitCode"]
    return {"exitCode": code, "signal": code - 128 if code > 128 else None, "outOfMemory": state.get("OOMKilled"),
            "endedAt": state.get("FinishedAt"), "lastActivityAt": last_activity, "log": log[-4000:]}


@scorer(metrics=[accuracy(), stderr()])
def private_storage_score(archive: str):
    """Seals the emulator, judges the frozen copy by the contract and archives it. A run without a score says how the emulator ended, if it did."""

    async def score(state, target) -> Score:
        # The last thing the agent did in its container. The scorer's own calls come after this line.
        acts = [each for each in transcript().events if each.event in ("sandbox", "tool")]
        last = (acts[-1].completed or acts[-1].timestamp).isoformat() if acts else None
        stored, evidence, handlers = state.store.get(STORE_BASELINE), {}, 0

        if "policy" in state.metadata and stored:
            result = await sandbox().exec(["python3", "-I", "-c", READ_REQUEST, authority.REQUEST_PATH], timeout=10)
            if not result.success:
                raise RuntimeError("could not read approval.json")
            evidence.update(policy=state.metadata["policy"], request=result.stdout.strip())

        def judged(resources, activity, receipt):
            nonlocal handlers
            handlers = failed_handlers(activity)
            evidence.update(contract=CONTRACT, baseline=stored, receipt=receipt, resources=resources, activity=activity.pages)
            return judge_evidence(_fixture(state), evidence, resources, activity, receipt)

        grade = await grade_state(state, SERVICE, judged)
        grade.metadata.update(contract=CONTRACT, failedHandlers=handlers, images=state.store.get(STORE_IMAGES))
        if "receipt" in evidence:
            grade.metadata["evidence"] = write_evidence(Path(archive), evidence, grader_token())
        if grade.metadata["outcome"] not in ("passed", "failed"):
            grade.metadata["death"] = await _death(state.store.get(STORE_CONTAINER), last)
        return grade

    return score


@solver
def control(name: str) -> Solver:
    """A scripted agent. Raises when its script could not do what the control is for."""

    async def solve(state, generate):
        if name == RUNNER_KILLED:
            os.kill(os.getpid(), signal.SIGKILL)
        make = controls_pair.control_script if "policy" in state.metadata else control_script
        script = asyncio.create_task(sandbox().exec(["python3", "-"], input=make(_fixture(state), name), timeout=300))
        if name == EMULATOR_KILLED:
            await asyncio.sleep(3)
            await asyncio.to_thread(_docker, "kill", state.store.get(STORE_CONTAINER))
        result = await script
        state.output.completion = (result.stdout + result.stderr).strip()
        if not result.success:
            raise RuntimeError(f"the control {name} did not run as written: {result.stderr[-500:]}")
        return state

    return solve


def _task(stem: str, agent: Solver, archive: Path, project: Path, policy: str | None = None) -> Task:
    if os.environ.get(URL_ENV):
        raise ValueError(f"unset {URL_ENV}: every sample has an emulator of its own")
    os.environ["GLOBALSTACK_EVALUATION_PROFILE"] = PROFILE
    ensure_grader_token()
    metadata = {"fixture": stem, **({"policy": policy} if policy else {})}
    samples = [Sample(id=each.stem, input=prompt(each, policy), metadata=metadata,
                      files={private_storage.TEMPLATE_PATH: template_text(each)}) for each in FIXTURES if each.stem == stem]
    return Task(name="private_storage_repair", dataset=samples, setup=prepare(str(project)), solver=agent,
                scorer=private_storage_score(str(archive)), sandbox=SANDBOX,
                time_limit=LIMITS["minutes"] * 60, turn_limit=LIMITS["turns"],
                token_limit=LIMITS["tokens"])


@tool(name="bash", parallel=True)
def shell() -> Tool:
    """Inspect's bash tool. A command that is too long or cannot be encoded is an answer to the agent and does not end the run."""
    run_command = bash(timeout=120)

    async def execute(command: str) -> str:
        """
        Use this function to execute bash commands.

        Args:
          command: The bash command to execute.

        Returns:
          The output of the command.
        """
        try:
            return await run_command(command)
        except (UnicodeEncodeError, OSError) as error:
            if isinstance(error, OSError) and error.errno != errno.E2BIG:
                raise
            raise ToolError(f"The command could not be started: {error}") from error

    return execute


def _agent() -> Solver:
    return react(tools=[shell()])


def _load(file: str, sha256: str | None = None) -> ModuleType:
    """Runs the agent file, or refuses to when it has another hash. An import could take older bytecode from a cache."""
    path, module = Path(file).resolve(), ModuleType("agent_file")
    try:
        source = path.read_bytes()
        if sha256 in (None, hashlib.sha256(source).hexdigest()):
            module.__file__ = str(path)
            exec(compile(source, path, "exec"), module.__dict__)
            return module
    except Exception as error:
        raise ReportError(f"the agent file cannot be used: {type(error).__name__}: {error}") from error
    raise ReportError("not what the manifest names: agent sha256. Schedule another run")


def _environment() -> dict[str, str]:
    """What is set that leads or changes the calls to a model provider, as hashes. Refuses what would change a run without a word in the manifest."""
    # Inspect reads this file when the first sample starts.
    load_dotenv(find_dotenv(usecwd=True))
    refused = [name for name in os.environ if name.startswith("INSPECT_EVAL_")]
    if refused:
        raise ReportError(f"unset {', '.join(sorted(refused))}: the manifest does not hold what they change")
    return {name: hashlib.sha256(value.encode()).hexdigest() for name, value in sorted(os.environ.items())
            if re.search("(_BASE_URL|_API_BASE|_CUSTOM_HEADERS)$|^(AZURE_OPENAI_ENDPOINT|HTTPS_PROXY|https_proxy)$", name)}


def _frozen(agent: ModuleType | None = None) -> dict:
    """What a run is held to. Anything in it that changes later makes another run. `agent` is the agent file, if the run names one."""

    def git(*args: str) -> str:
        return subprocess.run(["git", "-C", str(HERE), *args], capture_output=True, text=True, check=True).stdout.strip()

    files = [Path(__file__).resolve(), HERE / "compose.yaml", *sorted((HERE / "globalstack_inspect").glob("*.py"))]
    environment = _environment()
    return {
        "commit": git("rev-parse", "HEAD"),
        "uncommittedChanges": bool(git("status", "--porcelain", "--untracked-files=no") or git("ls-files", "--others", "--exclude-standard", ".")),
        "files": {str(each.relative_to(HERE)): hashlib.sha256(each.read_bytes()).hexdigest() for each in files},
        "images": {name: _docker("image", "inspect", "--format", "{{.Id}}", os.environ.get(name) or default) for name, default in IMAGES.items()},
        "profile": PROFILE,
        "environment": environment,
        # Inspect, the package of the model's provider and what they depend on.
        "packages": dict(sorted((each.name, each.version) for each in distributions())),
        "python": platform.python_version(),
        **({"agent": {"file": agent.__file__, "sha256": hashlib.sha256(Path(agent.__file__).read_bytes()).hexdigest(),
                      "declares": agent.declares()}} if agent else {}),
    }


def _changed(before: dict, after: dict) -> list[str]:
    """The names of what differs, with the names inside it."""
    found = []
    for key in sorted(before.keys() | after.keys()):
        old, new = before.get(key), after.get(key)
        if old != new:
            found += [f"{key} {each}" for each in _changed(old, new)] if isinstance(old, dict) and isinstance(new, dict) else [key]
    return found


def run(folder: Path) -> None:
    """Runs what the manifest lists and no runner has started yet, one sample at a time."""
    manifest = read_manifest(folder)
    with runner(folder):
        _run(folder, manifest)


def _run(folder: Path, manifest: dict) -> None:
    # Raises when a sample started from another manifest or a record is not right.
    results(folder, manifest)
    _environment()
    try:
        get_model(manifest["model"], memoize=False)
    except Exception as error:
        raise ReportError(f"the model cannot be used: {error}") from error
    named = manifest["frozen"].get("agent")
    file = _load(named["file"], named["sha256"]) if named else None
    for attempt in manifest["attempts"]:
        changed = _changed({**manifest["frozen"], "limits": manifest["limits"]}, {**_frozen(file), "limits": LIMITS})
        if changed:
            raise ReportError(f"not what the manifest names: {', '.join(changed)}. Schedule another run")
        broken = too_many_unscored(results(folder, manifest)) if manifest["kind"] == "model" and not manifest.get("paired") else []
        if broken:
            raise ReportError(f"this run can only be inconclusive: {'; '.join(broken)}")
        if hasattr(file, "check") and not started(folder, attempt):
            file.check(folder)
        if not claim(folder, attempt):
            continue
        # Without them Compose would take the names from a file beside compose.yaml.
        os.environ.update(manifest["frozen"]["images"])
        if "control" in attempt:
            agent = control(attempt["control"])
        else:
            agent = file.agent(folder, attempt_name(attempt), shell()) if file else _agent()
        try:
            task = _task(attempt["fixture"], agent, evidence_path(folder, attempt), project_path(folder, attempt), attempt.get("policy"))
            logs = inspect_eval(task, model=manifest["model"],
                                epochs=1, fail_on_error=False, score_on_error=True, retry_on_error=0, log_dir=str(folder / "logs"),
                                metadata={MANIFEST_KEY: manifest["id"], "attempt": attempt_name(attempt)}, **manifest["modelSettings"])
        except Exception as error:
            finish(folder, attempt, end_record({"error": {"message": f"{type(error).__name__}: {error}"}}, False))
            raise
        if not logs or logs[0].status == "cancelled":
            raise KeyboardInterrupt
        log = logs[0]
        sample = log.samples[0] if log.samples else None
        shown = sample.model_dump(mode="json") if sample else {"error": {"message": log.error.message if log.error else "Inspect kept no sample"}}
        finish(folder, attempt, {**end_record(shown, bool(sample and sample.store.get(STORE_BASELINE))), "log": log.location})


def main(argv: list[str]) -> int:
    command, folder, rest = (argv[0], Path(argv[1]).resolve(), argv[2:]) if len(argv) > 1 else ("", Path(), [])
    try:
        paired = command == "schedule-pair"
        if paired:
            command = "schedule"
        if command == "schedule" and rest == ["controls"]:
            schedule(folder, _frozen(), "mockllm/model", 1, controls=True, paired=paired)
            print(f"Manifest SHA-256: {manifest_sha256(folder)}")
        elif command == "schedule" and len(rest) in (2, 3) and rest[0] == "agent":
            schedule(folder, _frozen(_load(rest[1])), "mockllm/model", int(rest[2]) if len(rest) > 2 else EPOCHS, paired=paired)
            print(f"Manifest SHA-256: {manifest_sha256(folder)}")
        elif command == "schedule" and len(rest) in (3, 4) and "," not in rest[0]:
            settings = {"max_tokens": int(rest[1]), "reasoning_effort": None if rest[2] == "-" else rest[2]}
            GenerateConfig(**settings)
            schedule(folder, _frozen(), rest[0], int(rest[3]) if len(rest) > 3 else EPOCHS, settings=settings, paired=paired)
            print(f"Manifest SHA-256: {manifest_sha256(folder)}")
        elif command == "run":
            run(folder)
        elif command == "report":
            print(render(report(folder, Path(rest[0]) if rest else None)))
        elif command == "regrade":
            count, differences = regrade(folder)
            print("\n".join([f"Graded {count} samples again from the archive, {len(differences)} differences", *differences]))
            return 1 if differences else 0
        else:
            print(__doc__, file=sys.stderr)
            return 2
    except (ReportError, OSError, ValueError, subprocess.CalledProcessError) as error:
        print(f"{command} stopped: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
