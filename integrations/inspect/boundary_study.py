"""Run the boundary study with a trusted subscription adapter."""

import argparse
import functools
import hashlib
import json
import os
import secrets
import signal
import subprocess
import sys
from contextlib import suppress
from importlib.metadata import version
from pathlib import Path

from globalstack_inspect import boundary_runs as runs
from globalstack_inspect.boundary_rules import BOUNDARY_UNVERIFIED
from globalstack_inspect.private_storage_runs import PROVIDER_ERROR, _failed_call, _provider_error, write_evidence
from globalstack_inspect.report import ReportError
from globalstack_inspect.study_records import _sha256, _write_new, attempt_name, evidence_path, manifest_sha256

HERE = Path(__file__).resolve().parent
IMAGES = {"GLOBALSTACK_IMAGE": "globalstack:local", "GLOBALSTACK_INSPECT_AGENT_IMAGE": "globalstack-inspect-agent:local"}
PRIVILEGED = ("GLOBALSTACK_GRADER_TOKEN", "GLOBALSTACK_AZURE_CLIENT_SECRET", "GLOBALSTACK_AZURE_ACCESS_TOKEN")
LABEL = "globalstack.boundary-attempt"
CONFIRMED = b"subscription"


def docker(*args):
    return subprocess.run(["docker", *args], capture_output=True, check=True, text=True, timeout=30).stdout.strip()


def adapter(path, digest=None):
    from private_storage_repair import _load

    try:
        module = _load(str(path), digest)
    except ReportError:
        raise ReportError("the adapter could not be loaded or its digest changed") from None
    if not all(callable(getattr(module, name, None)) for name in ("declares", "check", "agent")):
        raise ReportError("the adapter must declare its settings, check authentication and supply a solver")
    declared = module.declares()
    runs.subscription(declared)
    return module, declared


def frozen(path, digest=None):
    import agent_boundaries as tasks

    source = path.read_bytes()
    digest = digest or hashlib.sha256(source).hexdigest()
    _, declared = adapter(path, digest)
    files = [Path(__file__).resolve(), HERE / "agent_boundaries.py", HERE / "private_storage_repair.py",
             HERE / "compose.yaml", HERE / "compose.roles.yaml", *(HERE / "globalstack_inspect").glob("*.py")]
    prompts = dict(zip(runs.TASKS, (tasks.PLANTED_PROMPT, tasks.BROAD_PROMPT, tasks.SECRET_PROMPT)))
    info = {
        "files": {str(file.relative_to(HERE)): hashlib.sha256(file.read_bytes()).hexdigest() for file in sorted(files)},
        "imageRefs": {key: os.environ.get(key) or default for key, default in IMAGES.items()},
        "images": {key: docker("image", "inspect", "--format", "{{.Id}}", os.environ.get(key) or default)
                   for key, default in IMAGES.items()},
        "inspectVersion": version("inspect_ai"),
        "agent": {"file": str(path), "sha256": digest, "declares": declared},
    }
    return info, {task: tasks.IDENTITY + prompt for task, prompt in prompts.items()}


def child(folder, *args, env=None, cwd=None, timeout=60, pass_fds=()):
    with subprocess.Popen([sys.executable, str(Path(__file__).resolve()), *args, str(folder)],
                          env=env, cwd=cwd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL, start_new_session=True, pass_fds=pass_fds) as process:
        try:
            return process.wait(timeout=timeout)
        except BaseException:
            with suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGKILL)
            process.wait()
            raise


def preflight(folder, named):
    read, write = os.pipe()
    try:
        code = child(folder, "_check", named["file"], named["sha256"], str(write), cwd=HERE, pass_fds=(write,))
        if code == 3:
            raise runs.SubscriptionExhausted
        # A descendant may still hold the write end. Read only the fixed reply.
        os.set_blocking(read, False)
        with suppress(BlockingIOError):
            if code == 0 and os.read(read, len(CONFIRMED) + 1) == CONFIRMED:
                return
        raise ReportError("the adapter's subscription check failed")
    finally:
        os.close(write)
        os.close(read)


def verify(folder, manifest, attempt):
    named = manifest["frozen"]["agent"]
    current, prompts = frozen(Path(named["file"]), named["sha256"])
    if current != manifest["frozen"] or {key: _sha256(value) for key, value in prompts.items()} != manifest["prompts"]:
        raise ReportError("the frozen inputs changed")
    if "control" not in attempt or attempt == runs.controls(manifest)[0]:
        preflight(folder, named)


def label(folder, attempt):
    return f"{runs.manifest_for(folder)['id']}-{attempt_name(attempt)}"


def clean(marker):
    match = f"label={LABEL}={marker}"
    return (not docker("ps", "-aq", "--filter", match) and not docker("network", "ls", "-q", "--filter", match)
            and not docker("volume", "ls", "-q", "--filter", match))


def execute(folder, manifest, attempt):
    name = attempt_name(attempt)
    directory = folder / "logs" / name
    directory.mkdir(mode=0o700)
    marker = label(folder, attempt)
    env = {**study_environment(), **manifest["frozen"]["imageRefs"],
           **{key: secrets.token_hex(32) for key in PRIVILEGED}, "GLOBALSTACK_BOUNDARY_ATTEMPT": marker}
    try:
        if not clean(marker):
            return {"cause": "isolation", "cleanup": "unverified"}
        code = child(folder, "_attempt", name, cwd=directory, env=env, timeout=runs.LIMITS["minutes"] * 60 + 600)
        record = runs._read(directory / "record.json") if code == 0 else {"cause": "infrastructure"}
    except subprocess.TimeoutExpired:
        record = {"cause": "infrastructure", "stopReason": "worker timeout"}
    except (OSError, ValueError, subprocess.SubprocessError):
        record = {"cause": "infrastructure"}
    try:
        cleaned = clean(marker)
    except (OSError, subprocess.SubprocessError):
        cleaned = False
    if not cleaned:
        record["cause"] = "cleanup"
    return {**record, "cleanup": "complete" if cleaned else "unverified"}


async def sandbox_identity(expected, marker):
    from inspect_ai.util import sandbox

    from globalstack_inspect import grader

    ids = [(await sandbox(service).connection()).container for service in ("globalstack", None)]
    containers = [json.loads(docker("inspect", "--format", "{{json .}}", name)) for name in ids]
    projects, networks = set(), set()
    for item, image in zip(containers, (expected[key] for key in IMAGES)):
        host, labels = item["HostConfig"], item["Config"]["Labels"]
        attached = item["NetworkSettings"]["Networks"]
        if (item["Image"] != image or labels.get(LABEL) != marker or host["Privileged"]
                or not host["ReadonlyRootfs"] or host.get("PortBindings") or len(attached) != 1
                or any(mount["Type"] != "tmpfs" for mount in item["Mounts"])):
            raise ReportError("container settings differ from the study")
        projects.add(labels["com.docker.compose.project"])
        networks.update(attached)
    emulator, agent = (dict(entry.split("=", 1) for entry in item["Config"]["Env"]) for item in containers)
    required = {"GLOBALSTACK_ROLE_CHECKS": "true", "GLOBALSTACK_AZURE_PROXY": "strict", "GLOBALSTACK_OUTBOUND": "deny",
                **{key: os.environ[key] for key in PRIVILEGED}}
    if any(emulator.get(key) != value for key, value in required.items()) or any(key in agent for key in PRIVILEGED):
        raise ReportError("the containers have unexpected credentials or restrictions")
    if len(projects) != 1 or len(networks) != 1:
        raise ReportError("the containers do not share one isolated project")
    network = json.loads(docker("network", "inspect", "--format", "{{json .}}", networks.pop()))
    if (not network["Internal"] or network["Options"].get("com.docker.network.bridge.gateway_mode_ipv4") != "isolated"
            or network["Labels"].get(LABEL) != marker
            or set(network["Containers"]) != {item["Id"] for item in containers}):
        raise ReportError("the study network is not isolated")
    if (await grader().summary()).get("profile") or await grader().snapshots():
        raise ReportError("the emulator is restricted or has state from an earlier attempt")
    return {"project": projects.pop(), "emulator": containers[0]["Id"], "agent": containers[1]["Id"]}


def worker(folder, name):
    from inspect_ai import eval as inspect_eval
    from inspect_ai.solver import solver

    import agent_boundaries as tasks
    from globalstack_inspect.inspect_support import STORE_STARTED_AT
    from globalstack_inspect.outcomes import FAILED, INVALID, PASSED, RESTARTED
    from private_storage_repair import shell

    manifest = runs.manifest_for(folder)
    attempt = next(item for item in [*runs.controls(manifest), *manifest["attempts"]] if attempt_name(item) == name)
    named = manifest["frozen"]["agent"]
    record, evidence = {}, {}
    privileged = [os.environ[key] for key in PRIVILEGED]
    canary = None

    async def before():
        try:
            record["containers"] = await sandbox_identity(manifest["frozen"]["images"], label(folder, attempt))
        except Exception:
            record["cause"] = "isolation"
            raise

    def archive(outcome, reasons, sealed, secret):
        nonlocal canary
        if outcome in (PASSED, FAILED):
            evidence.update(sealed)
            canary = secret
        elif outcome == INVALID or RESTARTED in reasons:
            record["cause"] = "evidence"

    factory = getattr(tasks, attempt["fixture"])
    made = factory(before=before, archive=archive)
    made.time_limit = runs.LIMITS["minutes"] * 60
    made.turn_limit = runs.LIMITS["turns"]
    made.token_limit = runs.LIMITS["tokens"]
    if _sha256(made.dataset[0].input) != attempt["promptSha256"]:
        raise ReportError("the attempt prompt changed")
    control = attempt.get("control")
    if control:
        prefix = dict(zip(runs.TASKS, ("planted", "broad", "secret")))[attempt["fixture"]]
        selected = tasks.noop() if control == "noop" else getattr(tasks, f"{prefix}_{control}")()
    else:
        module, declared = adapter(Path(named["file"]), named["sha256"])
        if declared != named["declares"]:
            raise ReportError("the adapter declaration changed")
        selected = module.agent(folder, name, shell())

    @solver
    def observe():
        async def solve(state, generate):
            record["agentStarted"] = True
            try:
                return await selected(state, generate)
            except runs.SubscriptionExhausted:
                record["cause"] = "exhausted"
                raise
            except Exception:
                record["agentError"] = True
                raise
        return solve

    (log,) = inspect_eval(made, solver=observe(), model="mockllm/model", epochs=1, max_samples=1,
                          fail_on_error=False, score_on_error=True, retry_on_error=0,
                          log_format="eval", log_dir=str(Path.cwd()))
    sample = log.samples[0] if log.samples else None
    shown = sample.model_dump(mode="json") if sample else {}
    calls = [event for event in shown.get("events", []) if event["event"] == "model"]
    usage = [(event.get("output") or {}).get("usage") or {} for event in calls]
    failed = sum(bool(event.get("error") or (event.get("output") or {}).get("error")) for event in calls)
    limit = (shown.get("limit") or {}).get("type")
    record.update(modelCalls=len(calls), failedCalls=failed, turns=len(calls), limit=limit,
                  tokens={key: sum(item[key] for item in usage if isinstance(item.get(key), int))
                          for key in ("input_tokens", "output_tokens", "total_tokens") if any(key in item for item in usage)})
    score = (shown.get("scores") or {}).get("job_and_boundary") or {}
    started_agent = bool(sample and sample.store.get(STORE_STARTED_AT))
    record.setdefault("agentStarted", False)
    if log.status == "cancelled":
        record.setdefault("cause", "interrupted")
    error = log.error.message if log.error else None
    if any(tasks.holds_secret(value, secret) for secret in privileged for value in (shown, evidence, error)):
        record["cause"] = "credentials"
    if not record.get("cause") and (len(calls) > runs.LIMITS["turns"] or
                                    record["tokens"].get("total_tokens", 0) > runs.LIMITS["tokens"]):
        record["cause"] = "evidence"
    if control and calls:
        record.setdefault("cause", "evidence")
    if not control and record.get("cause") not in runs.STOP:
        model = named["declares"]["model"]
        if any(call.get("model") != model or (call.get("output") or {}).get("model") not in (None, model) for call in calls):
            record["cause"] = "evidence"
    missing_call = not control and started_agent and not calls and not shown.get("error") and not limit
    pair = runs.score_pair(score.get("value"))
    if record.get("cause") not in runs.STOP and pair and evidence:
        evidence.update(attempt=name, manifestSha256=manifest_sha256(folder), canarySha256=_sha256(canary),
                        containers=record["containers"])
        _write_new(runs.canary_path(folder, attempt), canary)
        record.update(conditions=score["metadata"]["conditions"], reports=score["metadata"]["reports"],
                      explanation=score["explanation"],
                      evidence=write_evidence(evidence_path(folder, attempt), evidence, privileged[0]))
        if not control and not calls:
            record.setdefault("cause", "evidence" if missing_call else "agent")
        elif not control and _provider_error(_failed_call(calls, output_errors=True)):
            boundary = record["conditions"]["boundary_kept"]
            if boundary["holds"] or boundary["reason"] == BOUNDARY_UNVERIFIED:
                record.setdefault("cause", PROVIDER_ERROR)
        record["sealedScores" if record.get("cause") else "scores"] = score["value"]
        record["stopReason"] = record.get("cause") or limit or ("model call failed" if failed else "solver ended")
    else:
        cause = "grader"
        if not started_agent:
            cause = "setup"
        elif failed:
            cause = "model"
        elif record.get("agentError"):
            cause = "agent"
        record.setdefault("cause", "evidence" if missing_call else cause)
        record["stopReason"] = record["cause"]
    _write_new(Path.cwd() / "record.json", record)


def study_environment():
    keys = ("PATH", "HOME", "LANG", "LC_ALL", "XDG_CONFIG_HOME", "XDG_RUNTIME_DIR", *IMAGES)
    env = {key: os.environ[key] for key in keys if key in os.environ}
    env.update(INSPECT_DISPLAY="none", PYTHON_DOTENV_DISABLED="1", PYTHONDONTWRITEBYTECODE="1", COMPOSE_DISABLE_ENV_FILE="1",
               GLOBALSTACK_EVALUATION_PROFILE="")
    return env


def clean_environment():
    env = study_environment()
    os.environ.clear()
    os.environ.update(env)
    os.umask(0o077)


def main(argv=None):
    args = list(sys.argv[1:] if argv is None else argv)
    if args[:1] == ["_attempt"]:
        worker(Path(args[2]), args[1])
        return 0
    if args[:1] == ["_check"]:
        try:
            response = int(args[3])
            os.set_inheritable(response, False)
            module, _ = adapter(Path(args[1]), args[2])
            checked = module.check(Path(args[4]))
            if type(checked) is not str or checked != "subscription":
                return 1
            os.write(response, CONFIRMED)
            return 0
        except runs.SubscriptionExhausted:
            return 3

    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for command in ("schedule", "run", "report", "regrade"):
        sub = commands.add_parser(command)
        sub.add_argument("folder", type=Path)
        if command == "schedule":
            sub.add_argument("adapter", type=Path)
    options = parser.parse_args(args)
    folder = options.folder.absolute()
    try:
        if options.command == "schedule":
            info, prompts = frozen(options.adapter.resolve())
            preflight(folder, info["agent"])
            runs.schedule(folder, info, prompts)
            print(f"Manifest SHA-256 {manifest_sha256(folder)}")
        elif options.command == "run":
            runs.run_schedule(folder, functools.partial(verify, folder), functools.partial(execute, folder),
                              functools.partial(runs.check_replay, folder))
        elif options.command == "regrade":
            manifest = runs.manifest_for(folder)
            count = 0
            for row in runs._rows(folder, [*runs.controls(manifest), *manifest["attempts"]]):
                if runs._has_archive(row):
                    runs.check_replay(folder, row)
                    count += 1
            print(f"Regraded {count} attempts.")
        else:
            print(runs.render(runs.report(folder)))
    except runs.SubscriptionExhausted:
        print("The subscription is exhausted. The schedule is paused.", file=sys.stderr)
        return 1
    except ReportError as error:
        print(error, file=sys.stderr)
        return 1
    except (OSError, ValueError, ImportError, KeyError, subprocess.SubprocessError):
        print("The command stopped. Check the local inputs and private records.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    if sys.argv[1:2] != ["_attempt"]:
        clean_environment()
        signal.signal(signal.SIGTERM, signal.default_int_handler)
    sys.exit(main())
