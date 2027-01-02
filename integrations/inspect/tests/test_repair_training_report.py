import asyncio
import contextlib
import hashlib
import io
import json
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "training"))
import evaluate_repair
import train_repair
from evaluate_repair import ReportError, locked_versions, main, report
from globalstack_inspect.repair_episode import NAMES, fitting_action
from globalstack_inspect.repair_variants import VERSION, repair_task
from protocol import PROTOCOL, SMOKE, SUCCESS_RULE
from train_repair import evaluation_schedule, sha256, training_schedule

CODE = {"commit": "abc", "uncommittedChanges": False, "sources": {"trainer": "hash"}}
MODEL = {"revision": "r", "baseSha256": "base", "answers": {"public": 1, "key": 2, "none": 3, "owner": 4},
         "versions": locked_versions(),
         "threads": 3, "parameters": 8, "trainable": 4}
SHORT = {**SMOKE, "episodes": 14}

def jsonl(path, lines):
    path.write_text("".join(json.dumps(each) + "\n" for each in lines), "utf-8")

class Record:
    def __init__(self, folder, protocol, scores, source, excluded):
        self.folder = folder
        schedules = {"train": {str(seed): training_schedule(protocol, seed) for seed in protocol["seeds"]},
                     "evaluation": evaluation_schedule(protocol)}
        plan = {"protocol": protocol, "successRule": SUCCESS_RULE, "schedules": schedules,
                "generator": VERSION, "manifest": {"revision": "r"}, "createdNs": time.time_ns(), **source}
        (folder / "plan.json").write_text(json.dumps(plan), "utf-8")
        header = {"planSha256": sha256(folder / "plan.json"), "code": source}
        files, adapters = {}, {}
        for arm in protocol["arms"]:
            for seed in protocol["seeds"]:
                name = f"{arm}-{seed}"
                initial = self.adapter(name, "initial", f"initial-{seed}")
                final = self.adapter(name, "final", name)
                adapters.setdefault("untrained", initial["adapterSha256"])
                adapters[name] = final["adapterSha256"]
                files[name] = [initial["fileSha256"], final["fileSha256"]]
                schedule = schedules["train"][str(seed)]
                rows = [{"episode": i, "exerciseSeed": each, **({"excluded": "broken"} if i < excluded else {"reward": i % 2})}
                        for i, each in enumerate(schedule)]
                start = {"arm": arm, "seed": seed, **header, "policy": {**MODEL, "adapterSha256": initial["adapterSha256"]}}
                end = {"completed": True, "code": source, "seconds": 1, "final": final}
                jsonl(folder / f"train-{name}.jsonl", [start, {"initial": initial}, *rows, end])
        header["adaptersSha256"] = hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest()
        for name, digest in adapters.items():
            policy = {**MODEL, "adapterSha256": digest}
            rows = []
            for i, seed in enumerate(schedules["evaluation"]):
                reward = int(i < scores.get(name, scores.get(name.split("-")[0], 0)))
                action = fitting_action(repair_task(seed, "eval").fixture) if reward else NAMES["owner"]
                choice = next(key for key, value in NAMES.items() if value == action)
                rows.append({"episode": i, "exerciseSeed": seed, "reward": reward, "choice": choice, "action": action})
            end = {"completed": True, "code": source, "reloadedPolicy": policy, "reloaded": [row["choice"] for row in rows]}
            jsonl(folder / f"eval-{name}.jsonl", [{"name": name, **header, "policy": policy}, *rows, end])

    def adapter(self, name, stage, digest):
        path = self.folder / f"train-{name}.{stage}.safetensors"
        path.write_text(digest, "utf-8")
        return {"adapterSha256": digest, "fileSha256": sha256(path), "baseSha256": "base"}

    def change(self, log, row, **values):
        path = self.folder / f"{log}.jsonl"
        lines = [json.loads(line) for line in path.read_text("utf-8").splitlines()]
        for key, value in values.items():
            if value is None:
                del lines[row][key]
            else:
                lines[row][key] = value
        jsonl(path, lines)


class ReportTest(unittest.TestCase):
    def record(self, protocol=SHORT, scores=None, source=CODE, excluded=0):
        self.enterContext(mock.patch.object(evaluate_repair, "code", return_value=source))
        return Record(Path(self.enterContext(tempfile.TemporaryDirectory())), protocol, scores or {}, source, excluded)

    def test_verdicts(self):
        for scores, verdict in (({"reward": 60, "shuffled": 40, "untrained": 32}, "supported"),
                                ({"reward": 60, "shuffled": 61}, "worse"),
                                ({"reward": 60, "reward-2": 32}, "inconclusive"),
                                ({}, "unchanged")):
            with self.subTest(verdict=verdict):
                found = report(self.record(PROTOCOL, scores).folder)
                self.assertEqual(found["verdict"], verdict)
                self.assertEqual(found["accuracy"]["fixedAnswer"], 0.5)
                self.assertEqual(found["accuracy"]["reward"][2], scores.get("reward-2", scores.get("reward", 0)) / 64)
        self.assertIn("uncommitted", report(self.record(PROTOCOL, source={**CODE, "uncommittedChanges": True}).folder)["verdict"])

    def test_commands_use_the_plan_without_storing_a_report(self):
        folder = self.record().folder
        with contextlib.redirect_stdout(io.StringIO()) as output:
            self.assertEqual(main(["report", str(folder)]), 0)
        self.assertIn("no verdict", json.loads(output.getvalue())["verdict"])
        self.assertFalse((folder / "report.json").exists())
        self.assertFalse((folder / "record-id").exists())

    def test_foreign_evaluation_with_same_adapter_is_refused(self):
        record = self.record()
        record.change("eval-reward-0", 0, name="shuffled-0")
        with self.assertRaisesRegex(ReportError, "another name"):
            report(record.folder)

    def test_evaluation_refuses_any_previous_evaluation_before_dispatch(self):
        for interrupted in (False, True):
            with self.subTest(interrupted=interrupted):
                folder = self.record().folder
                (folder / "eval-reward-0.jsonl").unlink()
                if interrupted:
                    (folder / "eval-untrained.jsonl").write_bytes(b"")
                before = {each.name: each.read_bytes() for each in folder.iterdir()}
                with mock.patch.object(evaluate_repair, "side_by_side") as dispatch:
                    with self.assertRaisesRegex(ReportError, "train and evaluate in a new folder"):
                        asyncio.run(evaluate_repair.evaluate(folder))
                    dispatch.assert_not_called()
                self.assertEqual({each.name: each.read_bytes() for each in folder.iterdir()}, before)

    def test_training_refuses_a_nonempty_folder_before_dispatch(self):
        for existing in ("plan.json", "train-reward-0.jsonl", "notes"):
            with self.subTest(existing=existing):
                record = self.record(SMOKE)
                folder = record.folder
                manifest = self.record().folder / "plan.json"
                plan = {key: value for key, value in train_repair.read_plan(folder).items() if key != "createdNs"}
                if existing == "plan.json":
                    (folder / "train-reward-0.jsonl").write_bytes(b"")
                else:
                    folder = folder / "new"
                    folder.mkdir()
                    (folder / existing).write_text("previous work", "utf-8")
                before = {each.name: each.read_bytes() for each in folder.iterdir()}
                with mock.patch.object(train_repair, "frozen", return_value=plan), mock.patch.object(train_repair, "side_by_side") as dispatch:
                    with contextlib.redirect_stderr(io.StringIO()) as errors:
                        self.assertEqual(train_repair.main([str(folder), str(manifest), "--smoke"]), 1)
                    self.assertIn("new folder", errors.getvalue())
                    dispatch.assert_not_called()
                self.assertEqual({each.name: each.read_bytes() for each in folder.iterdir()}, before)

    def test_training_dispatches_every_arm_in_a_new_or_empty_folder(self):
        manifest = self.record().folder / "plan.json"
        for empty in (False, True):
            with self.subTest(empty=empty):
                folder = manifest.parent / str(empty)
                if empty:
                    folder.mkdir()
                with mock.patch.object(train_repair, "frozen", return_value={"protocol": SMOKE}), mock.patch.object(train_repair, "side_by_side") as dispatch:
                    self.assertEqual(train_repair.main([str(folder), str(manifest), "--smoke"]), 0)
                dispatch.assert_awaited_once()
                self.assertEqual(set(dispatch.call_args.args[1]), {"train-reward-0.jsonl", "train-shuffled-0.jsonl"})
                self.assertEqual(train_repair.read_plan(folder)["protocol"], SMOKE)

    def test_plan_and_code(self):
        for name, row, fields, message in (
            ("train-reward-0", 0, {"planSha256": "other"}, "another plan or code"),
            ("train-reward-0", 0, {"arm": "shuffled"}, "another run"),
            ("train-reward-0", 0, {"seed": 1}, "another run"),
            ("train-shuffled-0", 0, {"code": {**CODE, "commit": "other"}}, "another plan or code"),
            ("eval-untrained", 0, {"planSha256": "other"}, "another planSha256"),
            ("train-shuffled-0", -1, {"code": {**CODE, "commit": "other"}}, "another plan or code"),
            ("eval-untrained", -1, {"code": {**CODE, "commit": "other"}}, "another code"),
        ):
            with self.subTest(name=name, fields=fields):
                record = self.record()
                record.change(name, row, **fields)
                with self.assertRaisesRegex(ReportError, message):
                    report(record.folder)
        record = self.record()
        with mock.patch.object(evaluate_repair, "code", return_value={**CODE, "commit": "other"}):
            with self.assertRaisesRegex(ReportError, "commit, tree and source"):
                report(record.folder)

    def test_model_and_adapters(self):
        for name, fields, message in (
            ("train-shuffled-0", {"adapterSha256": "initial-0", "revision": "other"}, "another model revision"),
            ("eval-reward-0", {"adapterSha256": "reward-0", "baseSha256": "other"}, "another model"),
            ("eval-reward-0", {"adapterSha256": "shuffled-0"}, "another adapter"),
        ):
            with self.subTest(message=message):
                record = self.record()
                record.change(name, 0, policy={**MODEL, **fields})
                with self.assertRaisesRegex(ReportError, message):
                    report(record.folder)
        record = self.record()
        (record.folder / "train-reward-0.final.safetensors").write_bytes(b"other")
        with self.assertRaisesRegex(ReportError, "another final adapter file"):
            report(record.folder)

    def test_schedule_reward_and_reload(self):
        for name, row, fields, message in (
            ("train-reward-0", 2, {"exerciseSeed": 999}, "another schedule"),
            ("eval-untrained", 1, {"episode": 1}, "another schedule"),
            ("eval-untrained", 1, {"reward": None}, "no valid reward"),
            ("eval-untrained", -1, {"reloaded": []}, "did not repeat the decisions"),
            ("eval-untrained", -1, {"completed": None}, "did not finish"),
        ):
            with self.subTest(message=message):
                record = self.record()
                record.change(name, row, **fields)
                with self.assertRaisesRegex(ReportError, message):
                    report(record.folder)

    def test_exclusion_limit(self):
        self.assertEqual(len(report(self.record(excluded=12).folder)["training"]["reward-0"]["excluded"]), 12)
        with self.assertRaisesRegex(ReportError, "too many excluded"):
            report(self.record(excluded=13).folder)

    def test_evaluation_records_decisions_from_a_fresh_policy(self):
        folder = self.record().folder
        for path in folder.glob("eval-*.jsonl"):
            path.unlink()
        first, reloaded = mock.AsyncMock(), mock.AsyncMock()
        first.start.return_value = reloaded.start.return_value = {**MODEL, "adapterSha256": "initial-0"}
        reloaded.ask.return_value = {"action": "none"}

        async def play(protocol, worker, process, seed, split, number, greedy):
            self.assertIn(process, [first, *others[::2]])
            return {"episode": number, "exerciseSeed": seed, "observation": "facts",
                    "choice": "none", "action": NAMES["none"], "reward": 0}

        policies = {name: {**MODEL, "adapterSha256": name} for name in evaluate_repair.names({"protocol": SHORT})[1:]}
        others = [mock.AsyncMock(**{"start.return_value": value, "ask.return_value": {"action": "none"}})
                  for value in policies.values() for _ in range(2)]
        with mock.patch.multiple(evaluate_repair, Policy=mock.Mock(side_effect=[first, reloaded, *others]), play=play):
            asyncio.run(evaluate_repair.evaluate(folder, command=lambda *args: []))
        self.assertEqual(reloaded.ask.await_count, len(evaluation_schedule(SHORT)))
        first.close.assert_awaited_once()
        reloaded.close.assert_awaited_once()
        self.assertEqual(len(list(folder.glob("eval-*.jsonl"))), 3)
        self.assertEqual(report(folder)["accuracy"]["untrained"], 0)

    def test_evaluation_requires_complete_training_before_dispatch(self):
        folder = self.record().folder
        for path in folder.glob("eval-*.jsonl"):
            path.unlink()
        (folder / "train-reward-0.jsonl").write_bytes(b"")
        with mock.patch.object(evaluate_repair, "side_by_side") as dispatch:
            with self.assertRaisesRegex(ReportError, "train-reward-0.jsonl: did not finish"):
                asyncio.run(evaluate_repair.evaluate(folder))
            dispatch.assert_not_called()

    def test_report_and_evaluation_respect_the_record_lock(self):
        folder = self.record().folder
        with train_repair.only_process(folder), contextlib.redirect_stderr(io.StringIO()):
            for command in ("report", "evaluate"):
                self.assertEqual(main([command, str(folder)]), 1)


if __name__ == "__main__":
    unittest.main()
