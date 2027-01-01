"""Train repair policies on grader rewards and shuffled rewards."""

from __future__ import annotations

import argparse
import asyncio
import fcntl
import hashlib
import itertools
import json
import os
import platform
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from functools import partial
from pathlib import Path
HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent)]
from globalstack_inspect.episodes import rollout  # noqa: E402
from globalstack_inspect.repair_episode import RepairWorker, make_repair_episode  # noqa: E402
from globalstack_inspect.repair_variants import HELD_OUT_NETWORKS, VERSION, repair_task  # noqa: E402
from protocol import PROTOCOL, SMOKE, SUCCESS_RULE, record_file, validate  # noqa: E402
LOCK = HERE / "requirements-cpu.lock"

class PolicyError(RuntimeError):
    """The model process failed or gave no answer in time. Its episode has no reward and the run ends."""

def sha256(path: Path) -> str:
    with record_file(path, "rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()

def ordered(items, key: str) -> list:
    return sorted(items, key=lambda item: hashlib.sha256(f"{key}/{item}".encode()).digest())

def training_schedule(protocol: dict, seed: int) -> list[int]:
    validate(protocol)
    problems = [index for index in range(64) if index % 8 in protocol["trainNetworks"]]
    schedule, block = [], 0
    while len(schedule) < protocol["episodes"]:
        schedule += [64 * block + index for index in ordered(problems, f"schedule/{seed}/{block}")]
        block += 1
    return schedule[:protocol["episodes"]]

def evaluation_schedule(protocol: dict) -> list[int]:
    validate(protocol)
    problems = [index for index in range(64) if index % 8 in protocol["heldOutNetworks"]]
    return [64 * variation + index for variation in range(protocol["evaluationVariations"]) for index in problems]

def require_training(protocol: dict, exercise_seed: int) -> None:
    if exercise_seed % 8 not in protocol["trainNetworks"] or exercise_seed % 8 in (*protocol["heldOutNetworks"], *HELD_OUT_NETWORKS):
        raise ValueError(f"the exercise {exercise_seed} is held out and must not be trained on")

def shuffled(rewards: list, seed: int, batch: int) -> list:
    return [rewards[index] for index in ordered(range(len(rewards)), f"shuffle/{seed}/{batch}")]

def code() -> dict:
    def git(*args: str) -> str:
        return subprocess.run(["git", "-C", str(HERE), *args], capture_output=True, text=True, check=True).stdout.strip()

    changed = git("status", "--porcelain", "--untracked-files=normal", "--", ":/", ":(exclude,top)node_modules")
    files = (*HERE.glob("*.py"), LOCK, *(HERE.parent / "globalstack_inspect").glob("*.py"))
    return {"commit": git("rev-parse", "HEAD"), "uncommittedChanges": bool(changed),
            "sources": {str(each.relative_to(HERE.parent)): sha256(each) for each in files}}

def frozen(protocol: dict, manifest: dict) -> dict:
    with open("/proc/meminfo", encoding="utf-8") as file:
        memory = int(file.readline().split()[1])
    return {
        "protocol": protocol, "successRule": SUCCESS_RULE,
        "schedules": {"train": {str(seed): training_schedule(protocol, seed) for seed in protocol["seeds"]},
                      "evaluation": evaluation_schedule(protocol)},
        "generator": VERSION, "manifest": manifest, **code(),
        "machine": {"cpus": os.cpu_count(), "memoryKb": memory, "python": platform.python_version(), "platform": platform.platform()},
    }

class Policy:
    def __init__(self, command: list[str], log: Path):
        self._command, self._log = command, log
        self._process = None
        self._asked = 0
        self.lost = False

    async def start(self) -> dict:
        with record_file(self._log, "ab") as errors:
            self._home = tempfile.TemporaryDirectory()
            # Nothing of the controller's environment goes to the model process.
            environment = {"PATH": os.environ["PATH"], "HOME": self._home.name, "HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1",
                           "OMP_NUM_THREADS": str(PROTOCOL["threads"])}
            self._process = await asyncio.create_subprocess_exec(
                *self._command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=errors, env=environment, cwd=self._home.name)
        return await self._read(600)

    async def _read(self, seconds: float) -> dict:
        try:
            async with asyncio.timeout(seconds):
                line = await self._process.stdout.readline()
            reply = json.loads(line)
        except (TimeoutError, ValueError) as error:
            raise PolicyError(f"no answer from the model process ({type(error).__name__}), see {self._log.name}") from error
        if not isinstance(reply, dict) or "error" in reply:
            raise PolicyError(f"the model process answered {str(reply)[:600]}")
        return reply

    async def ask(self, message: dict, seconds: float = 60) -> dict:
        if self.lost:
            raise PolicyError(f"the model process was ended, see {self._log.name}")
        self._asked += 1
        try:
            try:
                self._process.stdin.write(json.dumps({**message, "request": self._asked}).encode() + b"\n")
                await self._process.stdin.drain()
            except OSError as error:
                raise PolicyError(f"the model process is gone, see {self._log.name}") from error
            reply = await self._read(seconds)
            if reply.pop("request", None) != self._asked:
                raise PolicyError(f"the model process answered another request, see {self._log.name}")
        except BaseException:
            # What it still sends would be read as the answer to the next request. A cancelled episode ends up here too.
            self.lost = True
            if self._process.returncode is None:
                self._process.kill()
            raise
        return reply

    async def close(self) -> None:
        if self._process:
            if self._process.returncode is None:
                self._process.kill()
            await self._process.wait()
            self._home.cleanup()
            self._process = None

def policy_command(plan: dict, seed: int, adapter: Path | None = None) -> list[str]:
    command = [sys.executable, "-I", "-B", str(HERE / "policy.py"), "--manifest", json.dumps(plan["manifest"]), "--seed", str(seed),
               "--threads", str(PROTOCOL["threads"])]
    return command + (["--adapter", str(adapter)] if adapter else [])

def append(path: Path, entry: dict) -> None:
    with record_file(path, "a") as file:
        file.write(json.dumps(entry) + "\n")

async def play(protocol: dict, worker, policy: Policy, exercise_seed: int, split: str, number: int, greedy: bool) -> dict:
    if split == "train":
        require_training(protocol, exercise_seed)
    elif exercise_seed % 8 in HELD_OUT_NETWORKS and (split != "eval" or protocol != PROTOCOL):
        raise ValueError(f"the exercise {exercise_seed} is held out for the experiment")
    decided: dict = {}
    async def decide(text: str) -> str:
        decided.update(await policy.ask({"op": "decide", "id": str(number), "observation": text, "greedy": greedy}))
        return decided.get("action")
    worker.record = {}
    started = time.monotonic()
    try:
        outcome = await rollout(make_repair_episode(repair_task(exercise_seed, split), worker), decide, timeout_seconds=protocol["episodeSeconds"])
        result = {"reward": outcome.final.reward}
    except PolicyError:
        worker.close()
        raise
    except Exception as error:  # noqa: BLE001 - whatever broke, there is no reward and the cause is recorded
        worker.close()
        if policy.lost:
            raise PolicyError(f"episode {number} ended with a request to the model open ({type(error).__name__})") from error
        result = {"excluded": f"{type(error).__name__}: {str(error)[:600]}"}
    return {"episode": number, "exerciseSeed": exercise_seed, **worker.record, "probabilities": decided.get("probabilities"),
            **result, "seconds": round(time.monotonic() - started, 3)}

async def train_run(folder: Path, plan: dict, arm: str, seed: int, policy: Policy, worker) -> None:
    protocol, name = plan["protocol"], f"{arm}-{seed}"
    log, size = folder / f"train-{name}.jsonl", protocol["batch"]
    schedule = plan["schedules"]["train"][str(seed)]
    started, number = time.monotonic(), None
    record_file(log, "x").close()
    try:
        ready = await policy.start()
        append(log, {"arm": arm, "seed": seed, "planSha256": sha256(folder / "plan.json"), "code": code(), "policy": ready})
        path = folder / f"train-{name}.initial.safetensors"
        initial = await policy.ask({"op": "save", "path": str(path)})
        append(log, {"initial": {**initial, "fileSha256": sha256(path)}})
        baseline = None
        for batch, first in enumerate(range(0, len(schedule), size)):
            rewards: dict[str, int] = {}
            for number in range(first, min(first + size, len(schedule))):
                if time.monotonic() - started > protocol["runHours"] * 3600:
                    raise TimeoutError("the run reached its time limit")
                require_training(protocol, schedule[number])
                record = await play(protocol, worker, policy, schedule[number], "train", number, greedy=False)
                append(log, record)
                if "reward" in record:
                    rewards[str(number)] = record["reward"]
            if not rewards:
                # Drops the decisions the process still holds for this batch.
                await policy.ask({"op": "update", "advantages": {}})
                append(log, {"update": batch, "skipped": "no episode of the batch was scored"})
                continue
            actual = list(rewards.values())
            used = shuffled(actual, seed, batch) if arm == "shuffled" else actual
            before = 0.0 if baseline is None else baseline
            asked = time.monotonic()
            reply = await policy.ask({"op": "update", "advantages": {key: value - before for key, value in zip(rewards, used)}}, 300)
            reply = {**reply, "seconds": round(time.monotonic() - asked, 3)}
            mean = sum(actual) / len(actual)
            baseline = mean if baseline is None else protocol["baselineDecay"] * baseline + (1 - protocol["baselineDecay"]) * mean
            append(log, {"update": batch, "episodes": list(rewards), "rewards": actual, "used": used, "baseline": before, **reply})
        path = folder / f"train-{name}.final.safetensors"
        final = await policy.ask({"op": "save", "path": str(path)})
        append(log, {"completed": True, "code": code(), "final": {**final, "fileSha256": sha256(path)}, "seconds": round(time.monotonic() - started, 1)})
    except Exception as error:
        append(log, {"interrupted": f"{type(error).__name__}: {str(error)[:600]}", "lastEpisode": number})
        raise
    finally:
        await policy.close()

def prepare(folder: Path, protocol: dict, manifest_path: Path) -> dict:
    if folder.exists() and any(folder.iterdir()):
        raise ValueError(f"{folder} is not empty. Use a new folder.")
    manifest = json.loads(manifest_path.read_text("utf-8"))
    plan = frozen(protocol, manifest)
    if protocol == PROTOCOL and plan["uncommittedChanges"]:
        raise ValueError("the tree has uncommitted changes: a run of the protocol starts from a commit")
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    plan["createdNs"] = time.time_ns()
    with record_file(folder / "plan.json", "x") as file:
        file.write(json.dumps(plan, indent=1))
    return plan

def read_plan(folder: Path) -> dict:
    return json.loads((folder / "plan.json").read_text("utf-8"))

@contextmanager
def only_process(folder: Path):
    descriptor = os.open(folder, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(descriptor)

async def side_by_side(jobs: int, work: dict) -> None:
    limit = asyncio.Semaphore(jobs)
    async def one(name: str, run) -> None:
        async with limit:
            worker = RepairWorker()
            try:
                await run(worker)
                print(f"finished {name}", flush=True)
            finally:
                worker.close()
    results = await asyncio.gather(*(one(name, run) for name, run in work.items()), return_exceptions=True)
    failed = [f"{name}: {type(error).__name__}: {str(error)[:600]}" for name, error in zip(work, results) if isinstance(error, BaseException)]
    if failed:
        raise RuntimeError("did not finish: " + "; ".join(failed))

async def train(folder: Path, plan: dict, command=policy_command, jobs: int = 1) -> None:
    async def run(arm, seed, worker):
        await train_run(folder, plan, arm, seed, Policy(command(plan, seed), folder / f"train-{arm}-{seed}.log"), worker)
    with only_process(folder):
        await side_by_side(jobs, {f"train-{arm}-{seed}.jsonl": partial(run, arm, seed)
                                  for seed, arm in itertools.product(plan["protocol"]["seeds"], plan["protocol"]["arms"])})

def jobs_argument(text: str) -> int:
    if (jobs := int(text)) < 1:
        raise argparse.ArgumentTypeError("at least 1")
    return jobs

def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("run", type=Path)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("--smoke", action="store_true", help="32 episodes that show the path works and give no verdict")
    parser.add_argument("--jobs", type=jobs_argument, default=1, help="runs side by side, each with the threads of the protocol")
    args = parser.parse_args(argv)
    folder, protocol = args.run.resolve(), SMOKE if args.smoke else PROTOCOL
    try:
        plan = prepare(folder, protocol, args.manifest)
        asyncio.run(train(folder, plan, jobs=args.jobs))
    except (OSError, RuntimeError, ValueError, subprocess.CalledProcessError) as error:
        print(f"training stopped: {error}", file=sys.stderr)
        return 1
    return 0

if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
