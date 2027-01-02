import asyncio
import json
import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "training"))

import train_repair  # noqa: E402
from globalstack_inspect.repair_variants import repair_task  # noqa: E402
from protocol import PROTOCOL, SMOKE, record_file  # noqa: E402
from globalstack_inspect.repair_episode import NAMES  # noqa: E402
from globalstack_inspect.episodes import Episode  # noqa: E402
from train_repair import PolicyError, evaluation_schedule, require_training, shuffled, training_schedule  # noqa: E402

class ScheduleTest(unittest.TestCase):
    def test_no_held_out_problem_can_enter_training(self):
        held_out = {repair_task(seed, "eval").fixture.address_space for seed in evaluation_schedule(PROTOCOL)}
        self.assertEqual(len(held_out), 2)
        for seed in PROTOCOL["seeds"]:
            schedule = training_schedule(PROTOCOL, seed)
            self.assertEqual(len(schedule), 1280)
            for each in schedule:
                require_training(PROTOCOL, each)
                self.assertNotIn(repair_task(each, "train").fixture.address_space, held_out)
        for each in evaluation_schedule(PROTOCOL):
            with self.assertRaisesRegex(ValueError, "held out"):
                require_training(PROTOCOL, each)
    def test_no_plan_but_the_experiment_reaches_its_held_out_networks(self):
        self.assertEqual({each % 8 for each in evaluation_schedule(SMOKE)}, set(SMOKE["heldOutNetworks"]))
        for schedule in (evaluation_schedule(SMOKE), training_schedule(SMOKE, 0)):
            self.assertFalse({each % 8 for each in schedule} & set(PROTOCOL["heldOutNetworks"]))
        for change in ({"heldOutNetworks": [6]}, {"heldOutNetworks": [4, 7]}, {"trainNetworks": [0, 6]}):
            for schedule in (evaluation_schedule, lambda plan: training_schedule(plan, 0)):
                with self.subTest(change), self.assertRaisesRegex(ValueError, "only for the experiment"):
                    schedule({**SMOKE, **change})
    def test_play_refuses_a_held_out_seed_before_reset(self):
        for protocol, split in ((SMOKE, "eval"), (SMOKE, "train"), (PROTOCOL, "train")):
            with self.subTest(split=split), mock.patch.object(train_repair, "rollout", new_callable=mock.AsyncMock) as rollout:
                with self.assertRaisesRegex(ValueError, "held out"):
                    asyncio.run(train_repair.play(protocol, mock.Mock(), mock.Mock(), 6, split, 0, greedy=split == "eval"))
                rollout.assert_not_awaited()
    def test_play_allows_practice_and_final_evaluation(self):
        for protocol, seed in ((SMOKE, 4), (PROTOCOL, 6)):
            with self.subTest(seed=seed), mock.patch.object(train_repair, "rollout", new_callable=mock.AsyncMock) as rollout:
                rollout.return_value.final.reward = 1
                record = asyncio.run(train_repair.play(protocol, mock.Mock(), mock.Mock(), seed, "eval", 0, greedy=True))
                self.assertEqual(record["reward"], 1)
                rollout.assert_awaited_once()
    def test_training_cycles_through_the_48_problems_with_new_names(self):
        first, second = training_schedule(PROTOCOL, 0), training_schedule(PROTOCOL, 1)
        for block in range(26):
            part = first[48 * block:48 * block + 48]
            self.assertEqual(sorted(each % 64 for each in part), [index for index in range(64) if index % 8 < 6])
            self.assertEqual({each // 64 for each in part}, {block})
        self.assertEqual(len(set(first)), 1280)
        self.assertNotEqual(first, second)
        self.assertEqual(first, training_schedule(PROTOCOL, 0))
    def test_evaluation_has_four_names_for_each_of_16_problems(self):
        schedule = evaluation_schedule(PROTOCOL)
        self.assertEqual(len(set(schedule)), 64)
        self.assertEqual(sorted({each % 64 for each in schedule}), [index for index in range(64) if index % 8 >= 6])
    def test_the_policy_answers_with_the_names_of_the_episode(self):
        self.assertEqual(PROTOCOL["answers"], list(NAMES))
    def test_shuffling_keeps_the_rewards_of_a_batch(self):
        markers = list(range(16))
        permutation = shuffled(markers, 0, 0)
        self.assertEqual(permutation[4], 4)
        self.assertCountEqual(permutation, markers)
        self.assertNotEqual(permutation, markers)
        rewards = [1, 0, 0, 1, 1, 0, 0, 0]
        dealt = [shuffled(rewards, 0, batch) for batch in range(8)]
        self.assertTrue(all(sorted(each) == sorted(rewards) for each in dealt))
        self.assertTrue(any(each != rewards for each in dealt))
        self.assertEqual(dealt[3], shuffled(rewards, 0, 3))

class SideBySideTest(unittest.TestCase):
    def test_runs_side_by_side_within_the_limit_and_one_failure_stops_no_other(self):
        running, most, done = 0, 0, []
        def run(name):
            async def start(worker):
                nonlocal running, most
                running += 1
                most = max(most, running)
                await asyncio.sleep(0.01)
                running -= 1
                if name == "1":
                    raise OSError("gone")
                done.append((name, worker))
            return start
        with self.assertRaisesRegex(RuntimeError, "did not finish: 1: OSError: gone$"), mock.patch("builtins.print"):
            asyncio.run(train_repair.side_by_side(2, {str(number): run(str(number)) for number in range(5)}))
        self.assertEqual((most, sorted(name for name, _ in done)), (2, ["0", "2", "3", "4"]))
        self.assertEqual(len({id(worker) for _, worker in done}), 4)

class RecordFileTest(unittest.TestCase):
    def setUp(self):
        self.folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
    def test_new_record_and_its_files_are_private(self):
        record = self.folder / "run"
        manifest = self.folder / "manifest.json"
        manifest.write_text("{}", "utf-8")
        mask = os.umask(0)
        try:
            with mock.patch.object(train_repair, "frozen", return_value={}):
                train_repair.prepare(record, SMOKE, manifest)
            with record_file(record / "policy.log", "a") as file:
                file.write("policy\n")
            self.assertEqual(stat.S_IMODE(record.stat().st_mode), 0o700)
            for path in record.iterdir():
                self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        finally:
            os.umask(mask)

class FakePolicy:
    def __init__(self):
        self.sent = []
    async def start(self):
        return {"baseSha256": "base"}
    async def ask(self, message, seconds=60):
        self.sent.append(message)
        if message["op"] == "save":
            Path(message["path"]).write_text("adapter", "utf-8")
        return {}
    async def close(self):
        self.closed = True

# Answers each request after what its message says to wait, and with another number when it says so.
SLOW_POLICY = """
import json, sys, time

print("{}", flush=True)
for line in sys.stdin:
    message = json.loads(line)
    time.sleep(message.get("wait", 0))
    print(json.dumps({"action": message.get("action"), "request": message["request"] + message.get("off", 0)}), flush=True)
"""

class PipeDeadlineTest(unittest.TestCase):
    def talk(self, body):
        async def run():
            log = Path(self.enterContext(tempfile.TemporaryDirectory())) / "policy.log"
            policy = train_repair.Policy([sys.executable, "-I", "-c", SLOW_POLICY], log)
            try:
                await policy.start()
                await body(policy)
            finally:
                await policy.close()
        asyncio.run(run())
    def test_an_answer_belongs_to_its_request(self):
        async def body(policy):
            self.assertEqual(await policy.ask({"action": "key"}), {"action": "key"})
            with self.assertRaisesRegex(PolicyError, "another request"):
                await policy.ask({"action": "key", "off": 1})
        self.talk(body)
    def test_a_late_answer_is_never_taken_for_the_next(self):
        async def body(policy):
            with self.assertRaisesRegex(PolicyError, "TimeoutError"):
                await policy.ask({"wait": 0.5, "action": "public"}, 0.1)
            await asyncio.sleep(0.6)
            with self.assertRaisesRegex(PolicyError, "was ended"):
                await policy.ask({"action": "key"})
            await policy._process.wait()
        self.talk(body)
    def test_an_episode_that_times_out_with_a_request_open_ends_the_run(self):
        def episode(exercise, worker):
            async def reset():
                return "text"
            return Episode(reset=reset, act=None, evaluate=None, max_steps=1)
        async def body(policy):
            async def ask(message, seconds=60):
                return await original({**message, "wait": 5})
            original, policy.ask = policy.ask, None
            policy.ask = ask
            with mock.patch.object(train_repair, "make_repair_episode", episode), self.assertRaisesRegex(PolicyError, "request to the model open"):
                await train_repair.play({**PROTOCOL, "episodeSeconds": 0.2}, mock.Mock(), policy, 0, "train", 0, False)
            self.assertTrue(policy.lost)
        self.talk(body)

class TrainRunTest(unittest.TestCase):
    def run_training(self, arm, rewards, schedule=None):
        folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        protocol = {**SMOKE, "episodes": len(rewards), "batch": 4}
        plan = {"protocol": protocol, "schedules": {"train": {"0": schedule or training_schedule(protocol, 0)}}}
        (folder / "plan.json").write_text(json.dumps(plan), "utf-8")
        answers = iter(rewards)
        async def play(protocol, worker, policy, exercise_seed, split, number, greedy):
            answer = next(answers)
            if isinstance(answer, Exception):
                raise answer
            return {"episode": number, "exerciseSeed": exercise_seed, **({"excluded": "broken"} if answer is None else {"reward": answer})}
        self.policy, self.log = FakePolicy(), folder / f"train-{arm}-0.jsonl"
        with mock.patch.multiple(train_repair, play=play, code=lambda: {}):
            asyncio.run(train_repair.train_run(folder, plan, arm, 0, self.policy, None))
    def lines(self):
        return [json.loads(line) for line in self.log.read_text("utf-8").splitlines()]
    def advantages(self):
        return [each["advantages"] for each in self.policy.sent if each["op"] == "update"]
    def test_only_scored_episodes_enter_an_update(self):
        self.run_training("reward", [1, None, 0, 1, None, None, None, None, 1, 1, 0, 0])
        first, dropped, second = self.advantages()
        self.assertEqual(dropped, {})
        self.assertEqual(first, {"0": 1.0, "2": 0.0, "3": 1.0})
        self.assertEqual(second, {"8": 1 - 2 / 3, "9": 1 - 2 / 3, "10": -2 / 3, "11": -2 / 3})
        skipped = [each for each in self.lines() if "skipped" in each]
        self.assertEqual([each["update"] for each in skipped], [1])
        self.assertEqual(sum("excluded" in each for each in self.lines()), 5)
        self.assertTrue(self.lines()[-1]["completed"])
    def test_the_baseline_is_a_moving_average(self):
        self.run_training("reward", [1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0])
        self.assertEqual([each["baseline"] for each in self.lines() if "update" in each], [0.0, 1.0, 0.9])
    def test_the_control_learns_from_shuffled_rewards(self):
        rewards = [1, 0, 0, 0, 1, 1, 0, 0]
        self.run_training("shuffled", rewards)
        updates = [each for each in self.lines() if "update" in each]
        for batch, update in enumerate(updates):
            self.assertEqual(update["rewards"], rewards[4 * batch:4 * batch + 4])
            self.assertEqual(update["used"], shuffled(update["rewards"], 0, batch))
            self.assertEqual(list(self.advantages()[batch].values()), [value - update["baseline"] for value in update["used"]])
        self.assertTrue(any(update["used"] != update["rewards"] for update in updates))
    def test_a_failed_model_process_ends_the_run_and_is_recorded(self):
        with self.assertRaises(PolicyError):
            self.run_training("reward", [1, PolicyError("no answer"), 1, 1])
        self.assertEqual(self.advantages(), [])
        self.assertEqual((self.lines()[-1]["interrupted"], self.lines()[-1]["lastEpisode"]), ("PolicyError: no answer", 1))
        self.assertFalse(any("completed" in each for each in self.lines()))
        self.assertTrue(self.policy.closed)
    def test_a_held_out_exercise_in_a_schedule_is_refused_before_it_is_played(self):
        with self.assertRaisesRegex(ValueError, "held out"):
            self.run_training("reward", [AssertionError("played"), 1], schedule=[6, 1])


if __name__ == "__main__":
    unittest.main()
