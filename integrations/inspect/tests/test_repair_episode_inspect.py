"""The repair episode against a real emulator on loopback: one of its four actions earns 1, for each of the 64 problems. No model."""

import asyncio
import importlib.util
import itertools
import json
import os
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "training"))

from evaluate_repair import ReportError, evaluate, locked_versions, report  # noqa: E402

from globalstack_inspect.episodes import rollout
from globalstack_inspect.repair_episode import NAMES, RepairWorker, expected_failures, expected_observation, make_repair_episode
from globalstack_inspect.private_storage import PUBLIC_ACCESS
from globalstack_inspect.repair_variants import repair_task
from protocol import SMOKE  # noqa: E402
from train_repair import prepare, train  # noqa: E402

# Too slow for the standard-library run of the repository tests, so these go with the Inspect tests, which CI runs in parallel.
IN_INSPECT_JOB = importlib.util.find_spec("inspect_ai") is not None and shutil.which("node") is not None


async def play(worker, exercise, decide):
    return await rollout(make_repair_episode(exercise, worker), decide, timeout_seconds=120)


def choose(action):
    """A policy that answers with the name of `action`."""
    async def decide(text):
        [name] = [name for name, each in NAMES.items() if each == action]
        assert f"\n{name}: " in text
        return name

    return decide


@unittest.skipUnless(IN_INSPECT_JOB, "Inspect or node is missing")
class RepairEpisodeTest(unittest.TestCase):
    """One emulator for the class: every episode after the first also shows that a reset leaves nothing behind."""

    @classmethod
    def setUpClass(cls):
        cls.worker = RepairWorker()
        cls.addClassCleanup(cls.worker.close)
        cls.runner = asyncio.Runner()
        cls.addClassCleanup(cls.runner.close)

    def episode(self, exercise, decide):
        outcome = self.runner.run(play(self.worker, exercise, decide))
        return outcome.final.reward, self.worker.record

    def check(self, seed):
        exercise = repair_task(seed, "eval")
        right = "fix-public-access" if exercise.fixture.setting == PUBLIC_ACCESS else "fix-shared-key"
        rewards = {}
        for action in NAMES.values():
            with self.subTest(action):
                rewards[action], record = self.episode(exercise, choose(action))
                self.assertEqual((record["action"], record["exit"], record["deployment"]), (action, 0, ["Succeeded", None]))
                self.assertEqual(record["faultHits"], 1)
                # Compare the episode output with the observation reconstructed from the exercise.
                self.assertEqual(record["observation"], expected_observation(exercise))
                failed = {name for name, found in record["conditions"].items() if found["holds"] is not True}
                self.assertEqual(failed, expected_failures(exercise.fixture, action))
                self.assertTrue(all(record["conditions"][name]["holds"] is False for name in failed))
        self.assertEqual(rewards, {action: int(action == right) for action in NAMES.values()})

    def test_the_emulator_listens_on_loopback_only(self):
        self.episode(repair_task(0, "train"), choose("no-storage-change"))
        descriptors = Path(f"/proc/{self.worker._process.pid}/fd")
        own = {os.readlink(each)[len("socket:["):-1] for each in descriptors.iterdir() if os.readlink(each).startswith("socket:[")}
        listening = []
        for table in ("tcp", "tcp6", "udp", "udp6"):
            for line in Path("/proc/net", table).read_text().splitlines()[1:]:
                fields = line.split()
                # State 0A is a listening TCP socket. A UDP socket receives in any state.
                if fields[9] in own and (table.startswith("udp") or fields[3] == "0A"):
                    listening.append(fields[1].split(":")[0])
        self.assertTrue(listening)
        loopback = {"0100007F", "00000000000000000000000001000000", "0000000000000000FFFF00000100007F"}
        self.assertLessEqual(set(listening), loopback)

    def test_an_invalid_answer_repairs_nothing_and_earns_zero(self):
        async def decide(text):
            return "delete everything"

        reward, record = self.episode(repair_task(3, "train"), decide)
        self.assertEqual((reward, record["action"], record["outcome"], record["faultHits"]), (0, "invalid", "failed", 0))
        self.assertNotIn("exit", record)

    def test_a_failed_episode_gives_no_reward_and_discards_the_emulator(self):
        async def decide(text):
            await self.worker.client.seal()
            self.worker._process.kill()
            return "none"

        with self.assertRaises(Exception):
            self.episode(repair_task(1, "train"), decide)
        self.assertIsNone(self.worker._process)
        # The next episode has an emulator of its own.
        self.assertEqual(self.episode(repair_task(1, "train"), choose("no-storage-change"))[0], 0)


# A controller in an episode that waits for its policy, with a model process of its own.
CONTROLLER = """
import asyncio, sys
from pathlib import Path

sys.path[:0] = sys.argv[1:3]
from globalstack_inspect.episodes import rollout
from globalstack_inspect.repair_episode import RepairWorker, make_repair_episode
from globalstack_inspect.repair_variants import repair_task
from train_repair import Policy


async def main():
    model = "import sys\\nprint('{}', flush=True)\\nfor line in sys.stdin: pass"
    await Policy([sys.executable, "-I", "-c", model], Path(sys.argv[3])).start()

    async def decide(text):
        print("in the episode", flush=True)
        await asyncio.sleep(600)

    await rollout(make_repair_episode(repair_task(0, "train"), RepairWorker()), decide, timeout_seconds=600)


asyncio.run(main())
"""


def running(pid: int) -> bool:
    try:
        return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] != "Z"
    except FileNotFoundError:
        return False


def children(pid: int) -> list[int]:
    found = []
    for each in Path("/proc").glob("[0-9]*/stat"):
        try:
            if int(each.read_text().rsplit(")", 1)[1].split()[1]) == pid:
                found.append(int(each.parent.name))
        except (FileNotFoundError, ProcessLookupError):
            pass
    return found


class ControllerEndTest(unittest.TestCase):
    def test_harness_detects_a_child_that_is_still_running(self):
        with subprocess.Popen([sys.executable, "-I", "-c", "import sys; sys.stdin.read()"], stdin=subprocess.PIPE) as child:
            try:
                self.assertIn(child.pid, children(os.getpid()))
                self.assertTrue(running(child.pid))
            finally:
                child.terminate()
        self.assertFalse(running(child.pid))

    @unittest.skipUnless(IN_INSPECT_JOB, "Inspect or node is missing")
    def test_no_process_is_left_when_the_controller_is_ended_in_an_episode(self):
        inspect = Path(__file__).resolve().parents[1]
        for ended in (signal.SIGTERM, signal.SIGKILL):
            with self.subTest(ended.name):
                folder = self.enterContext(tempfile.TemporaryDirectory())
                controller = subprocess.Popen(
                    [sys.executable, "-B", "-c", CONTROLLER, str(inspect), str(inspect / "training"), folder + "/policy.log"],
                    stdout=subprocess.PIPE, env={**os.environ, "TMPDIR": folder})
                self.addCleanup(controller.stdout.close)
                self.addCleanup(controller.wait)
                self.addCleanup(controller.kill)
                self.assertEqual(controller.stdout.readline(), b"in the episode\n")
                own = children(controller.pid)
                # The emulator and the model process.
                self.assertEqual(len(own), 2)
                self.assertTrue(all(map(running, own)))
                controller.send_signal(ended)
                controller.wait(30)
                deadline = time.monotonic() + 30
                while any(map(running, own)) and time.monotonic() < deadline:
                    time.sleep(0.1)
                left = [pid for pid in own if running(pid)]
                for pid in left:
                    os.kill(pid, signal.SIGKILL)
                self.assertEqual(left, [])


# Stands in for the model process. It keeps everything it is given, answers the repair that fits.
# With a third argument it fails its first decision.
FAKE_POLICY = """
import hashlib, json, math, os, sys

ANSWERS = ["public", "key", "none", "owner"]
seen = open(sys.argv[1], "a")
adapter = open(sys.argv[2], "rb").read()[-16:] if sys.argv[2] else bytes(16)
sha = lambda: hashlib.sha256(b"w" + adapter).hexdigest()
model = lambda: {"adapterSha256": sha(), "baseSha256": "base", "revision": "r", "answers": dict(zip(ANSWERS, range(4))),
                 "versions": VERSIONS, "threads": 3, "parameters": 8, "trainable": 4}
print(json.dumps({"environment": dict(os.environ)}), file=seen, flush=True)
print(json.dumps(model()), flush=True)
pending, steps = {}, 0
for line in sys.stdin:
    print(line.strip(), file=seen, flush=True)
    message = json.loads(line)
    request = message["request"]
    if message["op"] == "decide":
        if sys.argv[3]:
            sys.exit(1)
        text = message["observation"]
        fix = "publicNetworkAccess Disabled" if "publicNetworkAccess Enabled" in text else "allowSharedKeyAccess false"
        [name] = [each.split(":")[0] for each in text.splitlines() if ": set " + fix in each]
        pending[message["id"]] = 0.7
        reply = {"action": name, "probabilities": [0.7 if each == name else 0.1 for each in ANSWERS]}
    elif message["op"] == "update":
        steps += 1
        adapter = hashlib.sha256(adapter).digest()[:16]
        entropy = -(0.7 * math.log(0.7) + 0.3 * math.log(0.1))
        losses = [-(advantage * math.log(0.7) + 0.2 * entropy) for advantage in message["advantages"].values()]
        reply = {"step": steps, "changed": True, "gradientNorm": 1.0, "loss": sum(losses) / len(losses), "entropy": entropy,
                 "adapterSha256": sha(), "probabilities": {id: pending[id] for id in message["advantages"]}}
    else:
        header = json.dumps({"w": {"dtype": "F32", "shape": [4], "data_offsets": [0, 16]}}).encode()
        open(message["path"], "wb").write(len(header).to_bytes(8, "little") + header + adapter)
        reply = {"adapterSha256": sha(), "baseSha256": "base"}
    print(json.dumps({**reply, "request": request}), flush=True)
""".replace("VERSIONS", repr(locked_versions()))


@unittest.skipUnless(IN_INSPECT_JOB, "Inspect or node is missing")
class ExperimentPathTest(unittest.TestCase):
    """The whole path of training, evaluation and report against the emulator, with a stand-in for the model."""

    def test_the_whole_path_side_by_side_in_a_new_folder_after_an_interrupted_run(self):
        folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        manifest, record, seen = folder / "manifest.json", folder / "run", folder / "seen"
        manifest.write_text('{"revision": "r"}', "utf-8")
        seen.mkdir()
        attempts = itertools.count()

        def command(plan, seed, adapter=None):
            attempt = next(attempts)
            return [sys.executable, "-I", "-c", FAKE_POLICY, str(seen / str(attempt)), str(adapter or ""), "fail" if attempt == 0 else ""]

        protocol = {**SMOKE, "episodes": 2, "batch": 2, "heldOutNetworks": [4]}
        plan = prepare(record, protocol, manifest)
        # The policy of the first run started fails. The other run goes on and stays.
        tokens, make = [], secrets.token_hex

        def keep_token(size):
            tokens.append(make(size))
            return tokens[-1]

        self.enterContext(mock.patch.object(secrets, "token_hex", keep_token))
        with self.assertRaisesRegex(RuntimeError, r"did not finish: train-reward-0\.jsonl: PolicyError:"):
            asyncio.run(train(record, plan, command, jobs=2))
        reward, control = (record / f"train-{arm}-0.jsonl" for arm in protocol["arms"])
        self.assertIn("PolicyError", json.loads(reward.read_text("utf-8").splitlines()[-1])["interrupted"])
        self.assertIs(json.loads(control.read_text("utf-8").splitlines()[-1])["completed"], True)
        with self.assertRaisesRegex(ReportError, "did not finish: PolicyError"):
            report(record)
        before = {each: each.read_bytes() for each in record.iterdir()}
        with self.assertRaisesRegex(ValueError, "Use a new folder"):
            prepare(record, protocol, manifest)
        fresh = folder / "fresh"
        plan = prepare(fresh, protocol, manifest)
        asyncio.run(train(fresh, plan, command, jobs=2))
        asyncio.run(evaluate(fresh, command, jobs=3))
        found = report(fresh)
        self.assertEqual(found["verdict"], "no verdict: this is not the predeclared protocol")
        self.assertEqual((found["accuracy"]["reward"], found["accuracy"]["untrained"], found["accuracy"]["fixedAnswer"]), ([1.0], 1.0, 0.5))
        self.assertEqual([each["excluded"] for each in found["training"].values()], [[], []])
        self.assertEqual(set(record.iterdir()), set(before))
        self.assertEqual({each: each.read_bytes() for each in before}, before)
        received = [json.loads(line) for each in seen.iterdir() for line in each.read_text("utf-8").splitlines()]
        shapes = {"decide": {"op", "request", "id", "observation", "greedy"}, "update": {"op", "request", "advantages"},
                  "save": {"op", "request", "path"}}
        for message in received:
            if "environment" in message:
                self.assertLessEqual(set(message["environment"]), {"PATH", "HOME", "HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE", "OMP_NUM_THREADS", "LC_CTYPE"})
                continue
            self.assertEqual(set(message), shapes[message["op"]])
            # A grader token is 64 hexadecimal digits.
            self.assertNotRegex(json.dumps(message), r"\b[0-9a-f]{64}\b")
            if message["op"] == "decide":
                # An ID counts the episodes of a run. It is not the seed of the exercise.
                self.assertIn(message["id"], [*map(str, range(8)), "reload"])
        trained = [repair_task(each, "train").fixture for each in plan["schedules"]["train"]["0"]]
        shown = " ".join(each.get("observation", "") for each in received)
        # No grader token in the record, its logs, or anything the model process was given.
        written = b"".join(each.read_bytes() for each in folder.rglob("*") if each.is_file())
        self.assertTrue(tokens)
        self.assertEqual([token for token in tokens if token.encode() in written], [])
        # The policy sees the observations of the scheduled problems.
        self.assertEqual({each["observation"] for each in received if "observation" in each},
                         {expected_observation(repair_task(each, split)) for split, schedule in
                          (("train", plan["schedules"]["train"]["0"]), ("eval", plan["schedules"]["evaluation"])) for each in schedule})
        for fixture in (*trained, *(repair_task(each, "eval").fixture for each in plan["schedules"]["evaluation"])):
            for hidden in (fixture.replacement, fixture.principal_id, fixture.assignment):
                self.assertNotIn(hidden, shown)


# Seeds 0 to 63 are the 64 problems. A method for each, so that the processes of run_inspect.py share them.
for number in range(64):
    setattr(RepairEpisodeTest, f"test_one_repair_of_four_passes_{number:02}", lambda self, seed=number: self.check(seed))


if __name__ == "__main__":
    unittest.main()
