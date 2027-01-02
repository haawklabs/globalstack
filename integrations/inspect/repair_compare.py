"""Run and compare agents on the fixed repair tasks."""

import argparse
import ctypes
import hashlib
import json
import os
import re
import resource
import selectors
import shutil
import signal
import subprocess
import time
from contextlib import ExitStack
from pathlib import Path
from tempfile import TemporaryFile

from globalstack_inspect import study_records as records
from globalstack_inspect.repair_tasks import grade
from globalstack_inspect.repair_variants import repair_tasks

HERE = Path(__file__).resolve().parent
TASKS = {task.name: task for task in repair_tasks()}
SERVER_ENV = {"PATH": os.defpath, "GLOBALSTACK_ENABLE_DOCKER_WORKLOADS": "0"}
RULE = {"rounds": 3, "minimumPercentagePoints": 20, "winEveryRound": True}
LIBC = ctypes.CDLL(None, use_errno=True)
LOG_LIMIT = 1024**2


def world(task):
    return {"prompt": task.prompt, "broken": task.broken, "seed": task.seed, "probe": task.probe,
            "challenge": task.challenge and task.challenge["resource"]}


def server_command(config_fd, evidence_fd, calls):
    # The server gets a minimal PATH, which may not hold Node.
    return [shutil.which("node") or "node", "--disable-wasm-trap-handler", "--max-old-space-size=256", str(HERE / "repair_mcp.mjs"),
            str(config_fd), str(evidence_fd), str(calls)]


def source_hash():
    sources = [HERE / "repair_engine.mjs", HERE / "repair_mcp.mjs"]
    sources.extend(path for path in (HERE / "globalstack_inspect").rglob("*")
                   if path.is_file() and "__pycache__" not in path.parts and path.suffix not in (".pyc", ".pyo"))
    digest = hashlib.sha256()
    for path in sorted(sources, key=lambda path: path.relative_to(HERE).as_posix()):
        for field in (path.relative_to(HERE).as_posix().encode(), path.read_bytes()):
            digest.update(len(field).to_bytes(8, "big"))
            digest.update(field)
    return digest.hexdigest()


def plan(folder, tasks, agents, attempts, seconds, commit, *, single=False, env=()):
    if not tasks or len(set(tasks)) != len(tasks) or set(tasks) - TASKS.keys():
        raise ValueError("Choose distinct repair tasks.")
    if len(agents) != (1 if single else 2) or any(not re.fullmatch(r"[a-z][a-z0-9]{0,15}", label) for label in agents):
        raise ValueError("Use neutral agent labels.")
    if any(not isinstance(argv, list) or not argv or
           any(not isinstance(arg, str) or "\0" in arg for arg in argv) for argv in agents.values()):
        raise ValueError("Supply each command as an argument array.")
    if type(attempts) is not int or not 1 <= attempts <= 100 or type(seconds) is not int or not 1 <= seconds <= 3600:
        raise ValueError("Use 1 to 100 attempts per task per round and 1 to 3600 seconds per attempt.")
    if (not isinstance(env, (list, tuple)) or len(env) > 128
            or any(not isinstance(name, str) or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,127}", name)
                   for name in env) or len(set(env)) != len(env)):
        raise ValueError("Supply distinct environment variable names.")
    order = list(agents)
    schedule = [{"fixture": name, "control": label, "epoch": (round_ - 1) * attempts + trial,
                 "round": round_, "trial": trial, "level": TASKS[name].level}
                for round_ in range(1, 2 if single else RULE["rounds"] + 1) for name in tasks
                for trial in range(1, attempts + 1)
                for label in (order if (round_ + trial) % 2 == 0 else order[::-1])]
    digest = source_hash()
    folder.mkdir(mode=0o700)
    (folder / "attempts").mkdir(mode=0o700)
    records._write_new(folder / "manifest.json", {
        "commit": commit, "sourceSha256": digest, "tasks": tasks, "agents": agents, "attemptsPerRound": attempts,
        "seconds": seconds, "env": list(env), "rule": None if single else RULE, "schedule": schedule,
    })


def launch(stack, argv, *, env=SERVER_ENV, cwd=HERE, agent=False, stderr=subprocess.DEVNULL, **kwargs):
    parent = os.getpid()

    def limit_child():
        if LIBC.prctl(1, signal.SIGKILL, 0, 0, 0) or os.getppid() != parent:
            os._exit(125)
        if agent:
            return
        limits = {resource.RLIMIT_CORE: 0, resource.RLIMIT_NOFILE: 128, resource.RLIMIT_AS: 4 * 1024**3}
        for kind, limit in limits.items():
            _, hard = resource.getrlimit(kind)
            cap = limit if hard == resource.RLIM_INFINITY else min(hard, limit)
            resource.setrlimit(kind, (cap, cap))

    process = subprocess.Popen(argv, env=env, cwd=cwd, start_new_session=True,
                               preexec_fn=limit_child, stderr=stderr, **kwargs)

    def cleanup():
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.wait()

    stack.callback(cleanup)
    return process


def redact_log(buffer, redactions, read_limit):
    if not redactions:
        return buffer[:LOG_LIMIT]

    # At the read limit, use the extra bytes only to finish matches.
    safe_end = LOG_LIMIT if len(buffer) == read_limit else len(buffer)
    result = bytearray()
    offset = 0
    for match in redactions.finditer(buffer):
        if match.start() >= safe_end:
            break
        result.extend(buffer[offset:match.start()])
        result.extend(b"[redacted]")
        offset = match.end()
        if len(result) >= LOG_LIMIT:
            return result[:LOG_LIMIT]
    result.extend(buffer[offset:safe_end])
    return result[:LOG_LIMIT]


def capture(agent, logs, seconds, redactions, lookahead):
    deadline = time.monotonic() + seconds
    read_limit = LOG_LIMIT + lookahead
    buffers = [bytearray(), bytearray()]
    with selectors.DefaultSelector() as selector:
        for stream, buffer in zip((agent.stdout, agent.stderr), buffers):
            os.set_blocking(stream.fileno(), False)
            selector.register(stream, selectors.EVENT_READ, buffer)
        try:
            while agent.poll() is None:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise subprocess.TimeoutExpired(agent.args, seconds)
                if not selector.get_map():
                    agent.wait(timeout=remaining)
                    break
                for key, _ in selector.select(min(remaining, 0.05)):
                    data = os.read(key.fd, 65536)
                    if data:
                        key.data.extend(data[:read_limit - len(key.data)])
                    else:
                        selector.unregister(key.fileobj)
        finally:
            for key in selector.get_map().values():
                while len(key.data) < read_limit:
                    try:
                        data = os.read(key.fd, min(65536, read_limit - len(key.data)))
                    except BlockingIOError:
                        break
                    if not data:
                        break
                    key.data.extend(data)
            for log, buffer in zip(logs, buffers):
                log.write(redact_log(buffer, redactions, read_limit))


def run_attempt(folder, attempt, manifest):
    task = TASKS[attempt["fixture"]]
    calls = records._path(folder, attempt, "calls")
    scratch = records.project_path(folder, attempt)
    started, agent = time.monotonic(), None
    failures, reason = None, None
    try:
        scratch.mkdir(mode=0o700)
        with ExitStack() as files:
            files.callback(shutil.rmtree, scratch)
            prompt, tools, output = (scratch / name for name in ("prompt", "tools.json", "output"))
            prompt.write_text(task.prompt, encoding="utf-8")
            output.mkdir(mode=0o700)
            requests, replies = scratch / "requests", scratch / "replies"
            # Only the input pump keeps a request writer so its exit delivers EOF.
            tools.write_text(json.dumps({"mcpServers": {"repair": {
                "command": "/bin/sh", "args": [
                    "-c", 'exec 3<&0 4>"$1"; cat <&3 >&4 3<&- 4>&- & exec 3<&- 4>&-; exec cat "$2"',
                    "repair", str(requests), str(replies),
                ],
            }}}), encoding="utf-8")
            replacements = {"{prompt}": str(prompt), "{config}": str(tools), "{output}": str(output)}
            argv = [re.sub(r"\{(?:prompt|config|output)\}", lambda m: replacements[m[0]], arg)
                    for arg in manifest["agents"][attempt["control"]]]
            named_env = {name: os.environ[name] for name in manifest["env"] if name in os.environ}
            env = {"PATH": os.defpath, **named_env}
            secrets = sorted({os.fsencode(value) for value in named_env.values() if value}, key=len, reverse=True)
            redactions = re.compile(b"|".join(map(re.escape, secrets))) if secrets else None
            config = files.enter_context(os.fdopen(os.memfd_create("repair-world"), "w+b"))
            config.write(json.dumps(world(task)).encode())
            config.seek(0)
            evidence = files.enter_context(TemporaryFile(dir=scratch))
            fds = (config.fileno(), evidence.fileno())
            with ExitStack() as processes:
                for path in (requests, replies):
                    os.mkfifo(path, 0o600)
                server = launch(processes, ["/bin/sh", "-c",
                    'requests=$1 replies=$2; shift 2; exec "$@" <"$requests" >"$replies"',
                    "repair", str(requests), str(replies), *server_command(*fds, calls)], pass_fds=fds)
                config.close()
                name = records.attempt_name(attempt)
                logs = [files.enter_context(os.fdopen(
                    os.open(calls.parent / f"{name}.{stream}", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600),
                    "wb", buffering=0)) for stream in ("stdout", "stderr")]
                agent = launch(processes, argv, agent=True, env=env, cwd=output,
                               stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                files.enter_context(agent.stdout)
                files.enter_context(agent.stderr)
                try:
                    capture(agent, logs, manifest["seconds"], redactions, len(secrets[0]) if secrets else 0)
                except subprocess.TimeoutExpired:
                    reason = "time limit"
                else:
                    server_failed = server.poll() not in (None, 0)
                    if agent.returncode:
                        reason = "agent exited unsuccessfully"
            if reason is None:
                evidence.seek(0)
                data = evidence.read(16 * 1024 * 1024 + 1)
                if not data:
                    reason = "tool server exited" if server_failed else "task was not finished"
                elif len(data) > 16 * 1024 * 1024:
                    reason = "evidence limit"
                else:
                    failures = grade(task, json.loads(data))
                    if "setup" in failures:
                        failures, reason = None, "task setup did not match the grader"
    except KeyboardInterrupt:
        reason = "interrupted"
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError, AttributeError, IndexError):
        reason = "could not start or grade the attempt"
    return {"grade": failures, "reason": reason, "exitCode": agent.returncode if agent else None,
            "seconds": time.monotonic() - started, "calls": read_calls(calls)}


def read_calls(path):
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_bytes().splitlines(keepends=True) if line.endswith(b"\n")]


def read_study(folder):
    text = (folder / "manifest.json").read_text("utf-8")
    manifest, digest = json.loads(text), records._sha256(text)
    if manifest["rule"] != (None if len(manifest["agents"]) == 1 else RULE):
        raise ValueError("The study rule does not match.")
    names = {records.attempt_name(attempt) for attempt in manifest["schedule"]}
    ends = {}
    for path in (folder / "attempts").glob("*.*.json"):
        name, kind, _ = path.name.rsplit(".", 2)
        if kind not in ("start", "end"):
            continue
        entry = json.loads(path.read_bytes())
        if entry.get("manifestSha256") != digest:
            raise ValueError("The plan changed after an attempt started.")
        if name not in names or entry.get("attempt") != name:
            raise ValueError("The record does not match its attempt.")
        if kind == "end":
            start = path.with_name(f"{name}.start.json")
            try:
                data = start.read_bytes()
            except FileNotFoundError:
                raise ValueError("The end record has no start record.") from None
            begun = json.loads(data)
            if (begun.get("attempt") != name or begun.get("manifestSha256") != digest
                    or entry.get("startSha256") != hashlib.sha256(data).hexdigest()):
                raise ValueError("The end record does not match its start record.")
            ends[name] = entry.get("grade") == [] and not entry.get("reason")
    return manifest, digest, ends


def run(folder, commit):
    folder = folder.resolve()
    with records.runner(folder):
        manifest, digest, ends = read_study(folder)
        if "env" not in manifest or manifest.get("sourceSha256") != source_hash():
            raise ValueError("The repair source digest does not match the plan.")
        if manifest["commit"] != commit:
            raise ValueError("Use the commit recorded in the plan.")
        for path in (folder / "attempts").glob(".record-*"):
            path.unlink()
        for attempt in manifest["schedule"]:
            if records.attempt_name(attempt) in ends:
                continue
            if not records.claim(folder, attempt, digest=digest, include_attempt=True):
                scratch = records.project_path(folder, attempt)
                if scratch.exists():
                    shutil.rmtree(scratch)
                result = {"grade": None, "reason": "interrupted", "exitCode": None, "seconds": None,
                          "calls": read_calls(records._path(folder, attempt, "calls"))}
            else:
                result = run_attempt(folder, attempt, manifest)
            start = records._path(folder, attempt, "start").read_bytes()
            records.finish(folder, attempt, {**result, "startSha256": hashlib.sha256(start).hexdigest()}, digest=digest)
            if result.get("reason") == "interrupted" and result["seconds"] is not None:
                raise KeyboardInterrupt


def report(folder):
    manifest, _, ends = read_study(folder)
    result = {key: {} for key in ("agents", "tasks", "levels", "rounds")}
    completed = len(ends)
    for attempt in manifest["schedule"]:
        label = attempt["control"]
        solved = ends.get(records.attempt_name(attempt), False)
        for bucket in (result["agents"], result["tasks"].setdefault(attempt["fixture"], {}),
                       result["levels"].setdefault(attempt["level"], {}), result["rounds"].setdefault(attempt["round"], {})):
            count = bucket.setdefault(label, {"solved": 0, "scheduled": 0})
            count["solved"] += solved
            count["scheduled"] += 1
    if manifest["rule"] is None:
        return {**result, "completed": completed}
    high, low = sorted(result["agents"], key=lambda label: result["agents"][label]["solved"], reverse=True)
    stronger, weaker = result["agents"][high], result["agents"][low]
    wins = (completed == len(manifest["schedule"])
            and 100 * (stronger["solved"] - weaker["solved"]) >= RULE["minimumPercentagePoints"] * stronger["scheduled"]
            and all(row[high]["solved"] > row[low]["solved"] for row in result["rounds"].values()))
    return {**result, "completed": completed, "verdict": high if wins else "no clear difference"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["one", "plan", "run", "report"])
    parser.add_argument("folder", type=Path)
    parser.add_argument("spec", type=Path, nargs="?")
    parser.add_argument("--commit", help="Commit of a source checkout without readable Git metadata")
    args = parser.parse_args()
    folder = args.folder.resolve()
    if args.action == "report":
        print(json.dumps(report(folder), indent=2))
        return
    commit = args.commit
    try:
        git = subprocess.run(["git", "--no-optional-locks", "rev-parse", "HEAD"], cwd=HERE,
                             capture_output=True, text=True)
    except FileNotFoundError:
        pass
    else:
        if git.returncode == 0:
            commit = git.stdout.strip()
    if not commit or not re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", commit):
        parser.error("Git metadata is unavailable. Supply the source commit with --commit.")
    if args.commit and args.commit != commit:
        parser.error("The supplied commit differs from HEAD.")
    if args.action in ("one", "plan"):
        if args.spec is None:
            parser.error("a specification file is required")
        spec = json.loads(args.spec.read_bytes())
        if args.action == "one":
            plan(folder, [spec["task"]], {"a": spec["command"]}, 1, spec["seconds"], commit, single=True,
                 env=spec.get("env", []))
        else:
            plan(folder, commit=commit, **spec)
    if args.action != "plan":
        def interrupted(*_):
            raise KeyboardInterrupt

        signal.signal(signal.SIGTERM, interrupted)
        try:
            run(folder, commit)
        except KeyboardInterrupt:
            return 130


if __name__ == "__main__":
    raise SystemExit(main())
