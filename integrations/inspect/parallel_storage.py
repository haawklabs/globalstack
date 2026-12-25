"""Independent storage samples. The standard Compose sandbox owns one sample at a time."""

import argparse
import json
import os
import subprocess
import time
from pathlib import Path

from inspect_ai import Task, eval, task
from inspect_ai.agent import react
from inspect_ai.dataset import Sample
from inspect_ai.solver import solver
from inspect_ai.tool import bash
from inspect_ai.util import sandbox

from globalstack_inspect import ensure_grader_token, globalstack_setup, globalstack_state
from globalstack_inspect.capacity import CLAIM_WORKSPACE, admission, local_capacity, peak_overlap, shard
from globalstack_inspect.fleet import anchor, report, require_peak
from globalstack_inspect.reference import ARM_PRELUDE, ENVIRONMENT
from globalstack_inspect.variants import storage_task

COMPOSE = str(Path(__file__).with_name("compose.yaml").resolve())


@solver
def claim_workspace():
    async def solve(state, generate):
        result = await sandbox().exec(["python3", "-I", "-c", CLAIM_WORKSPACE], timeout=15)
        if not result.success:
            raise RuntimeError("workspace is not empty or is unavailable")
        state.metadata["claimed_ns"] = time.monotonic_ns()
        return state
    return solve


@solver
def finish_window():
    async def solve(state, generate):
        state.metadata["finished_ns"] = time.monotonic_ns()
        return state
    return solve


@solver
def reference():
    async def solve(state, generate):
        spec = storage_task(state.metadata["seed_id"], state.metadata["split"])
        script = ARM_PRELUDE + "\nrequests = " + repr(spec.reference) + """
for method, path, body in requests:
    status, _, _ = arm(method, path, body)
    if status >= 300:
        sys.exit("reference write failed")
for _ in range(30):
    status, _, body = arm("GET", path)
    if status == 200 and body["properties"].get("provisioningState") == "Succeeded":
        break
    time.sleep(1)
else:
    sys.exit("reference did not converge")
"""
        result = await sandbox().exec(["python3", "-"], input=script, timeout=90)
        if not result.success:
            raise RuntimeError("reference failed to deploy")
        state.output.completion = result.stdout
        return state
    return solve


@task
def parallel_storage(total: int = 2, index: int = 0, shards: int = 1, start: int = 0,
                     split: str = "eval", scripted: bool = False) -> Task:
    if os.environ.get("GLOBALSTACK_GRADER_URL"):
        raise ValueError("parallel samples require a separate Compose grader per sample")
    ensure_grader_token()
    samples = []
    for seed in shard(total, index, shards, start):
        exercise = storage_task(seed, split)
        samples.append(Sample(id=f"{split}-{seed}", input=ENVIRONMENT + exercise.prompt,
                              metadata={"expect": {"resources": exercise.expected}, "seed_id": seed, "split": split}))
    return Task(dataset=samples, setup=[claim_workspace(), globalstack_setup()], scorer=globalstack_state(),
                solver=[reference() if scripted else react(tools=[bash(timeout=120)]), finish_window()], sandbox=("docker", COMPOSE))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--total", type=int, required=True)
    parser.add_argument("--index", type=int, default=0)
    parser.add_argument("--shards", type=int, default=1)
    parser.add_argument("--start", type=int, default=0)
    parser.add_argument("--split", choices=["train", "eval"], default="eval")
    parser.add_argument("--network-slots", type=int, required=True, help="reserved internal networks on this Docker host")
    parser.add_argument("--max-workers", type=int)
    parser.add_argument("--min-peak", type=int, help="required simultaneous solver windows on this shard")
    parser.add_argument("--plan", action="store_true")
    parser.add_argument("--log-dir", default="logs")
    parser.add_argument("--windows", type=Path, help="new file for successful sample intervals")
    parser.add_argument("--clock-error-ms", type=int, help="bound including offset and drift over this run")
    parser.add_argument("--run-id", help="identifier shared by all shards of this run")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--reference", action="store_true")
    mode.add_argument("--model", help="explicit Inspect model for agent runs")
    args = parser.parse_args()
    if args.windows is not None:
        if not (args.run_id or "").strip() or args.clock_error_ms is None or args.clock_error_ms < 0:
            parser.error("--windows requires --run-id and a nonnegative --clock-error-ms")
        if args.windows.exists():
            parser.error("refusing to overwrite an existing report")
    ids = shard(args.total, args.index, args.shards, args.start)
    # The daemon may have a smaller allocation than the controller (e.g. Docker Desktop).
    info = subprocess.run(["docker", "info", "--format", "{{.NCPU}} {{.MemTotal}}"],
                          check=True, text=True, capture_output=True, timeout=20)
    cores, memory = map(int, info.stdout.split())
    host = local_capacity()
    host = host._replace(cpus=min(host.cpus, cores), memory=min(host.memory, memory))
    count, limits = admission(host, len(ids), args.network_slots, args.max_workers)
    print(json.dumps(dict(concurrent=count, limits=limits)), flush=True)
    if args.min_peak is not None:
        if args.min_peak < 1 or args.min_peak > count:
            parser.error(f"requested peak {args.min_peak} outside admitted range 1..{count} on this shard")
    if args.plan:
        return
    job = parallel_storage(args.total, args.index, args.shards, args.start, args.split, args.reference)
    clock = anchor()
    log, = eval(job, model="mockllm/model" if args.reference else args.model, log_dir=args.log_dir,
                max_samples=count, max_sandboxes=count, max_subprocesses=count, log_buffer=1, log_samples=True,
                fail_on_error=False, display="none")
    samples = log.samples or []
    if log.status != "success" or len(samples) != len(ids) or {s.id for s in samples} != {s.id for s in job.dataset}:
        raise SystemExit("incomplete sample set")
    # A sample that could not be scored (value N) is an error here, as one without a score is.
    failed = sum(bool(s.error) or not s.scores or any(v.value == "N" for v in s.scores.values()) for s in samples)
    passed = sum(not s.error and bool(s.scores) and all(v.value == "C" for v in s.scores.values()) for s in samples)
    # Only report measured overlap for complete, error-free samples on this shard.
    peak = None
    if not failed:
        windows = [(s.id, s.metadata.get("claimed_ns"), s.metadata.get("finished_ns")) for s in samples]
        peak = peak_overlap((s.id for s in job.dataset), windows)
        if peak > count:
            raise RuntimeError("measured concurrency exceeds admission")
    print(json.dumps(dict(completed=len(samples), correct=passed, errors=failed, peak_active_samples=peak)))
    if failed or (args.reference and passed != len(samples)):
        raise SystemExit(1)
    if args.windows is not None:
        with args.windows.open("x") as output:
            json.dump(report(args, windows, clock), output)
    if args.min_peak is not None:
        try:
            require_peak(args.min_peak, peak)
        except ValueError as error:
            parser.error(str(error))


if __name__ == "__main__":
    main()
