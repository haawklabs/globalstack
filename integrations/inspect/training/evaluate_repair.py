"""Evaluate the repair policies or print a fresh report from their record."""
import argparse
import asyncio
import hashlib
import json
import subprocess
import sys
from collections import Counter
from functools import partial
from pathlib import Path
from train_repair import (
    LOCK, Policy, append, code, evaluation_schedule, jobs_argument, only_process, play,
    policy_command, read_plan, record_file, sha256, side_by_side, training_schedule,
)
from protocol import PROTOCOL, SUCCESS_RULE, validate
from globalstack_inspect.repair_variants import VERSION, repair_task

class ReportError(Exception):
    """The record cannot carry a result."""

def require(holds, message):
    if not holds:
        raise ReportError(message)

def names(plan):
    protocol = plan["protocol"]
    return ["untrained", *(f"{arm}-{seed}" for arm in protocol["arms"] for seed in protocol["seeds"])]

def completed(path):
    with path.open(encoding="utf-8") as file:
        lines = [json.loads(line) for line in file]
    cause = lines[-1].get("interrupted", "no cause recorded") if lines else "empty log"
    require(lines and lines[-1].get("completed") is True, f"{path.name}: did not finish: {cause}")
    return lines[0], lines[1:-1], lines[-1]

def check_schedule(name, episodes, schedule):
    found = [(each["episode"], each["exerciseSeed"]) for each in episodes]
    require(found == list(enumerate(schedule)), f"{name}: another schedule")

def locked_versions():
    pinned = dict(line.split()[0].split("==") for line in LOCK.read_text("utf-8").splitlines() if "==" in line and not line.startswith("#"))
    return {name: pinned[name] for name in ("torch", "transformers", "peft")}

def identity(plan, policy):
    require(policy["revision"] == plan["manifest"]["revision"], "another model revision than the plan names")
    require(policy["versions"] == locked_versions(), "other packages than the lock names")
    require(policy["threads"] == plan["protocol"]["threads"] and list(policy["answers"]) == plan["protocol"]["answers"],
            "other threads or answers than the plan names")
    return {key: policy[key] for key in ("revision", "baseSha256", "answers", "versions", "threads", "parameters", "trainable")}

def check_plan(folder):
    plan = read_plan(folder)
    protocol = plan["protocol"]
    validate(protocol)
    expected = {"train": {str(seed): training_schedule(protocol, seed) for seed in protocol["seeds"]},
                "evaluation": evaluation_schedule(protocol)}
    require(plan["schedules"] == expected and plan["generator"] == VERSION, "the plan names another schedule or generator")
    source = {key: plan[key] for key in ("commit", "uncommittedChanges", "sources")}
    require(code() == source, "use the commit, tree and source files that the plan names")
    return plan, {"planSha256": sha256(folder / "plan.json"), "code": source}

def check_training(folder, plan, name, header):
    start, body, end = completed(folder / f"train-{name}.jsonl")
    arm, seed = name.rsplit("-", 1)
    require(start.get("planSha256") == header["planSha256"] and start["code"] == end["code"] == header["code"],
            f"train-{name}: another plan or code")
    require((start.get("arm"), start.get("seed")) == (arm, int(seed)), f"train-{name}: another run")
    episodes = [each for each in body if "episode" in each]
    check_schedule(f"train-{name}", episodes, plan["schedules"]["train"][seed])
    excluded = [each["excluded"] for each in episodes if "reward" not in each]
    require(len(excluded) <= plan["protocol"]["maxExcluded"], f"train-{name}: too many excluded episodes")
    initial, final = body[0]["initial"], end["final"]
    policy = start["policy"]
    require(initial["adapterSha256"] == policy["adapterSha256"]
            and initial["baseSha256"] == final["baseSha256"] == policy["baseSha256"], f"train-{name}: other initial weights")
    for stage, saved in (("initial", initial), ("final", final)):
        require(sha256(folder / f"train-{name}.{stage}.safetensors") == saved["fileSha256"], f"train-{name}: another {stage} adapter file")
    rewards = [each["reward"] for each in episodes if "reward" in each]
    return {"initial": initial, "final": final, "model": identity(plan, policy),
            "summary": {"seconds": end["seconds"], "excluded": excluded, "meanReward": sum(rewards) / len(rewards) if rewards else None,
                        "adapterChanged": final["adapterSha256"] != initial["adapterSha256"]}}

def evaluation_inputs(folder, plan, header):
    training = {name: check_training(folder, plan, name, header) for name in names(plan)[1:]}
    first = next(iter(training.values()))
    for name, run in training.items():
        seed = name.rsplit("-", 1)[1]
        require(run["model"] == first["model"], f"train-{name}: another model")
        require(run["initial"]["adapterSha256"] == training[f"reward-{seed}"]["initial"]["adapterSha256"],
                f"train-{name}: another initial adapter than the other arm")
    files = {name: [run[stage]["fileSha256"] for stage in ("initial", "final")] for name, run in training.items()}
    digest = hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest()
    return {"header": {**header, "adaptersSha256": digest}, "model": first["model"],
            "adapters": {"untrained": first["initial"]["adapterSha256"],
                         **{name: run["final"]["adapterSha256"] for name, run in training.items()}},
            "training": {name: run["summary"] for name, run in training.items()}}

def check_policy(plan, name, policy, inputs):
    require(identity(plan, policy) == inputs["model"], f"eval-{name}: another model than the training")
    require(policy["adapterSha256"] == inputs["adapters"][name], f"eval-{name}: another adapter than the one from training")

def check_start(plan, name, start, inputs):
    for key, value in {"name": name, **inputs["header"]}.items():
        require(start[key] == value, f"eval-{name}: another {key}")
    check_policy(plan, name, start["policy"], inputs)

def check_evaluation(folder, plan, name, inputs):
    start, episodes, end = completed(folder / f"eval-{name}.jsonl")
    check_start(plan, name, start, inputs)
    require(end["code"] == inputs["header"]["code"], f"eval-{name}: another code at completion")
    check_schedule(f"eval-{name}", episodes, plan["schedules"]["evaluation"])
    require(all(type(each.get("reward")) is int and each["reward"] in (0, 1) for each in episodes),
            f"eval-{name}: an observation has no valid reward")
    check_policy(plan, name, end["reloadedPolicy"], inputs)
    require(end["reloaded"] == [each["choice"] for each in episodes], f"eval-{name}: the reloaded adapter did not repeat the decisions")
    return episodes

def report(folder):
    try:
        return compare(folder)
    except (ArithmeticError, AttributeError, IndexError, KeyError, OSError, RuntimeError, TypeError, ValueError) as error:
        raise ReportError(f"the record is broken: {type(error).__name__}: {error}") from error

def compare(folder):
    plan, header = check_plan(folder)
    protocol, schedule = plan["protocol"], plan["schedules"]["evaluation"]
    seeds = protocol["seeds"]
    inputs = evaluation_inputs(folder, plan, header)
    planned = {f"eval-{name}.jsonl" for name in names(plan)} | {f"train-{name}.jsonl" for name in names(plan)[1:]}
    for path in folder.glob("*.jsonl"):
        require(path.name in planned, f"{path.name}: no such planned run")
    correct, chosen = {}, {}
    for name in names(plan):
        episodes = check_evaluation(folder, plan, name, inputs)
        correct[name] = [each["reward"] for each in episodes]
        chosen[name] = [each["action"] for each in episodes]
    def accuracy(name: str) -> float:
        return sum(correct[name]) / len(schedule)
    untrained = accuracy("untrained")
    reward = [accuracy(f"reward-{seed}") for seed in seeds]
    control = [accuracy(f"shuffled-{seed}") for seed in seeds]
    problems = sorted({each % 64 for each in schedule})
    # Correct answers of one held-out problem over all names and seeds, actual minus shuffled.
    differences = [sum(correct[f"reward-{seed}"][index] - correct[f"shuffled-{seed}"][index]
                       for seed in seeds for index, each in enumerate(schedule) if each % 64 == problem) for problem in problems]
    mean_reward, mean_control = sum(reward) / len(seeds), sum(control) / len(seeds)
    # The repair that fits is the one for the wrong setting, so a policy with one answer for everything is right for this share.
    fixed = max(Counter(repair_task(each, "eval").fixture.setting for each in schedule).values()) / len(schedule)
    if protocol != PROTOCOL or plan["successRule"] != SUCCESS_RULE:
        verdict = "no verdict: this is not the predeclared protocol"
    elif plan["uncommittedChanges"]:
        verdict = "no verdict: the tree had uncommitted changes"
    elif all(value > max(untrained, other, fixed) for value, other in zip(reward, control)):
        verdict = "supported"
    elif all(chosen[f"reward-{seed}"] == chosen["untrained"] for seed in seeds):
        verdict = "unchanged"
    elif mean_reward < untrained or mean_reward < mean_control:
        verdict = "worse"
    else:
        verdict = "inconclusive"
    return {
        "verdict": verdict, "successRule": plan["successRule"],
        "model": {"revision": plan["manifest"]["revision"], "files": plan["manifest"].get("files")},
        "accuracy": {"fixedAnswer": fixed, "untrained": untrained, "reward": reward, "shuffled": control, "rewardMean": mean_reward, "shuffledMean": mean_control},
        "difference": {"toShuffled": mean_reward - mean_control, "toUntrained": mean_reward - untrained,
                       "perProblem": {str(problem): value / (len(seeds) * protocol["evaluationVariations"])
                                      for problem, value in zip(problems, differences)}},
        "actions": {name: dict(Counter(actions)) for name, actions in chosen.items()},
        "training": inputs["training"],
    }

async def evaluate_one(folder: Path, plan: dict, name: str, worker, command, inputs) -> None:
    protocol = plan["protocol"]
    seed = protocol["seeds"][0] if name == "untrained" else int(name.rsplit("-", 1)[1])
    adapter = None if name == "untrained" else folder / f"train-{name}.final.safetensors"
    log = folder / f"eval-{name}.jsonl"
    record_file(log, "x").close()
    policy = Policy(command(plan, seed, adapter), folder / f"eval-{name}.log")
    records = []
    try:
        try:
            start = {"name": name, "policy": await policy.start(), **inputs["header"], "code": code()}
            check_start(plan, name, start, inputs)
            append(log, start)
            for number, exercise_seed in enumerate(plan["schedules"]["evaluation"]):
                record = await play(protocol, worker, policy, exercise_seed, "eval", number, greedy=True)
                records.append(record)
                append(log, record)
                if "reward" not in record:
                    raise ReportError(record.get("excluded", "the observation has no reward"))
        finally:
            await policy.close()
        # A new process with the saved adapter has to decide as before.
        policy = Policy(command(plan, seed, adapter), folder / f"eval-{name}.log")
        try:
            ready = await policy.start()
            check_policy(plan, name, ready, inputs)
            again = [(await policy.ask({"op": "decide", "id": "reload", "observation": each["observation"], "greedy": True}))["action"]
                     for each in records]
            require(again == [each["choice"] for each in records], f"eval-{name}: the reloaded adapter did not repeat the decisions")
        finally:
            await policy.close()
        append(log, {"completed": True, "code": code(), "reloaded": again, "reloadedPolicy": ready})
    except Exception as error:
        append(log, {"interrupted": str(error)[:600]})
        raise

async def evaluate(folder, command=policy_command, jobs=1):
    with only_process(folder):
        if previous := next(folder.glob("eval-*.jsonl"), None):
            raise ReportError(f"{previous.name} already exists. Keep the logs and train and evaluate in a new folder.")
        plan, header = check_plan(folder)
        if plan["protocol"] == PROTOCOL:
            require(not plan["uncommittedChanges"], "a run of the protocol starts from a commit")
            require(plan["successRule"] == SUCCESS_RULE, "the plan names another success rule")
        inputs = evaluation_inputs(folder, plan, header)
        async def run(name, worker):
            await evaluate_one(folder, plan, name, worker, command, inputs)
        await side_by_side(jobs, {f"eval-{name}.jsonl": partial(run, name) for name in names(plan)})

def main(argv):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("evaluate", "report"))
    parser.add_argument("run", type=Path)
    parser.add_argument("--jobs", type=jobs_argument, default=1)
    args = parser.parse_args(argv)
    folder = args.run.resolve()
    try:
        if args.command == "evaluate":
            asyncio.run(evaluate(folder, jobs=args.jobs))
        else:
            with only_process(folder):
                print(json.dumps(report(folder), indent=1))
    except (ReportError, RuntimeError, OSError, ValueError, KeyError, IndexError, TypeError, AttributeError, subprocess.CalledProcessError) as error:
        print(f"{args.command} stopped: {type(error).__name__}: {error}", file=sys.stderr)
        return 1
    return 0

if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
