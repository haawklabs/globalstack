import copy
import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout

from globalstack_inspect.report import MANIFEST_KEY, ReportError, main, new_manifest, report

VALUES = {"passed": "C", "failed": "I", "invalid": "N", "infrastructure_failure": "N"}


def sample(sample_id, outcome, epoch=1, **more):
    score = {"value": VALUES[outcome], "metadata": {"outcome": outcome, "reasons": ["why"]}}
    return {"id": sample_id, "epoch": epoch, "scores": {"globalstack_state": score}, **more}


def ran(manifest):
    """The manifest as the runner leaves it when the run returns, with the ID of each task's log."""
    return {**manifest, "evalIds": {task["name"]: f"eval-{task['name']}" for task in manifest["tasks"]}}


def log(manifest, samples, task="study", **spec):
    return {"eval": {"task": task, "eval_id": f"eval-{task}", "metadata": {MANIFEST_KEY: manifest["id"]}, "config": {}, **spec}, "samples": samples}


def counts(result):
    return [result[key] for key in ("scheduled", "passed", "failed", "infrastructure_failure", "invalid")]


class ReportTest(unittest.TestCase):
    def setUp(self):
        self.manifest = ran(new_manifest([("study", ["a", "b", "c", "d"])]))

    def test_the_four_counts_add_up_to_what_was_scheduled(self):
        result = report(self.manifest, [log(self.manifest, [sample("a", "passed"), sample("b", "failed"), sample("c", "invalid"), sample("d", "infrastructure_failure")])])
        self.assertEqual(counts(result), [4, 1, 1, 1, 1])
        self.assertEqual([result["pass_rate"], result["pass_rate_upper"]], [0.25, 0.75])
        self.assertNotIn("conditional_pass_rate", result)
        self.assertEqual(result["tasks"]["study"], {key: value for key, value in result.items() if key not in ("manifest", "tasks", "unscored")})
        self.assertEqual(result["unscored"], [
            {"task": "study", "sampleId": "c", "epoch": 1, "outcome": "invalid", "reason": "why"},
            {"task": "study", "sampleId": "d", "epoch": 1, "outcome": "infrastructure_failure", "reason": "why"}])

    def test_a_timeout_in_place_of_a_failure_cannot_raise_the_pass_rate(self):
        manifest = ran(new_manifest([("study", ["a", "b"])]))
        passed = sample("a", "passed")
        failed = report(manifest, [log(manifest, [passed, sample("b", "failed")])])
        timeout = report(manifest, [log(manifest, [passed, {"id": "b", "epoch": 1, "error": {"message": "timeout"}}])])
        self.assertEqual(timeout["pass_rate"], failed["pass_rate"])
        self.assertEqual([failed["pass_rate_upper"], timeout["pass_rate_upper"]], [0.5, 1.0])

    def test_an_attempt_without_a_usable_result_is_an_infrastructure_failure(self):
        passed = sample("a", "passed")
        cases = {
            "no record": [],
            "no log samples": None,
            "raised": [{**passed, "error": {"message": "boom"}}],
            "no scores": [{"id": "a", "epoch": 1, "scores": None}],
            "another scorer": [{"id": "a", "epoch": 1, "scores": {"other": passed["scores"]["globalstack_state"]}}],
            "no outcome": [{"id": "a", "epoch": 1, "scores": {"globalstack_state": {"value": "C"}}}],
            "unknown outcome": [{"id": "a", "epoch": 1, "scores": {"globalstack_state": {"value": "C", "metadata": {"outcome": "won"}}}}],
            "outcome is a list": [{"id": "a", "epoch": 1, "scores": {"globalstack_state": {"value": "C", "metadata": {"outcome": ["passed"]}}}}],
            "value says otherwise": [{"id": "a", "epoch": 1, "scores": {"globalstack_state": {"value": "C", "metadata": {"outcome": "failed"}}}}],
            "numeric value": [{"id": "a", "epoch": 1, "scores": {"globalstack_state": {"value": 1.0, "metadata": {"outcome": "passed"}}}}],
        }
        manifest = ran(new_manifest([("study", ["a"])]))
        for name, samples in cases.items():
            with self.subTest(name):
                result = report(manifest, [] if name == "no record" else [log(manifest, samples)])
                self.assertEqual(counts(result), [1, 0, 0, 1, 0])
                self.assertEqual([result["pass_rate"], result["pass_rate_upper"]], [0.0, 1.0])
                self.assertEqual(len(result["unscored"]), 1)

    def test_epochs_and_tasks_are_counted_one_attempt_each(self):
        manifest = ran(new_manifest([("one", [1, "1"]), ("two", ["x"])], epochs=2))
        result = report(manifest, [
            log(manifest, [sample(1, "passed"), sample(1, "failed", epoch=2), sample("1", "passed")], task="one")])
        self.assertEqual(counts(result), [6, 2, 1, 3, 0])
        self.assertEqual(counts(result["tasks"]["one"]), [4, 2, 1, 1, 0])
        self.assertEqual(counts(result["tasks"]["two"]), [2, 0, 0, 2, 0])
        self.assertEqual([(each["task"], each["sampleId"], each["epoch"]) for each in result["unscored"]], [("one", "1", 2), ("two", "x", 1), ("two", "x", 2)])

    def test_logs_that_are_not_one_attempt_at_the_manifest_are_refused(self):
        good = log(self.manifest, [sample("a", "passed")])
        other = ran(new_manifest([("study", ["a"])]))
        unfinished = {key: value for key, value in self.manifest.items() if key != "evalIds"}
        refused = {
            "another manifest": [log(other, [sample("a", "passed")])],
            "no manifest": [{"eval": {"task": "study"}, "samples": []}],
            "unknown task": [log(self.manifest, [], task="else")],
            "two logs": [good, copy.deepcopy(good)],
            "retry_on_error": [log(self.manifest, [sample("a", "passed")], config={"retry_on_error": 2})],
            "eval_set": [log(self.manifest, [sample("a", "passed")], eval_set_id="set")],
            "sample retried": [log(self.manifest, [sample("a", "passed", error_retries=[{"message": "first try"}])])],
            "unscheduled sample": [log(self.manifest, [sample("z", "passed")])],
            "unscheduled epoch": [log(self.manifest, [sample("a", "passed", epoch=2)])],
            "sample twice": [log(self.manifest, [sample("a", "failed"), sample("a", "passed")])],
            "a log with another ID, as a retry has": [log(self.manifest, [sample("a", "passed")], eval_id="eval-retry")],
            "a log without an ID": [log(self.manifest, [sample("a", "passed")], eval_id=None)],
        }
        for name, logs in refused.items():
            with self.subTest(name), self.assertRaises(ReportError):
                report(self.manifest, logs)
        report(self.manifest, [log(self.manifest, [sample("a", "passed")], config={"retry_on_error": 0})])
        # A run that never returned named no logs: its logs are refused, and without them nothing passed.
        with self.assertRaises(ReportError):
            report(unfinished, [good])
        self.assertEqual(counts(report(unfinished, [])), [4, 0, 0, 4, 0])

    def test_a_manifest_needs_distinct_ids_and_whole_epochs(self):
        for tasks in ([("study", ["a", "a"])], [("study", ["a"]), ("study", ["b"])], [("study", [None])], [("study", [1.5])], [("study", [True])]):
            with self.assertRaises(ReportError):
                new_manifest(tasks)
        for epochs in (0, -1, 1.0, True, "2"):
            with self.assertRaises(ValueError):
                new_manifest([("study", ["a"])], epochs=epochs)
        for scorer in ("", None, 3):
            with self.assertRaises(ValueError):
                new_manifest([("study", ["a"])], scorer=scorer)
        result = report(new_manifest([]), [])
        self.assertEqual([result["pass_rate"], result["pass_rate_upper"]], [None, None])

    def test_the_command_prints_the_report_or_says_why_not(self):
        with tempfile.TemporaryDirectory() as folder:
            paths = [os.path.join(folder, name) for name in ("manifest.json", "log.json")]
            for path, document in zip(paths, (self.manifest, log(self.manifest, [sample("a", "passed")]))):
                with open(path, "w", encoding="utf-8") as file:
                    json.dump(document, file)
            out = io.StringIO()
            with redirect_stdout(out):
                self.assertEqual(main(paths), 0)
            self.assertEqual(counts(json.loads(out.getvalue())), [4, 1, 0, 3, 0])
            err = io.StringIO()
            with redirect_stderr(err):
                self.assertEqual(main([*paths, paths[1]]), 1)
                self.assertEqual(main([]), 2)
                self.assertEqual(main([os.path.join(folder, "absent.json")]), 1)
                self.assertEqual(main([paths[1]]), 1)
                self.assertEqual(main([paths[0], paths[0]]), 1)
                self.assertEqual(main([paths[0], os.path.join(folder, "absent.json")]), 1)
            self.assertIn("more than one log", err.getvalue())


if __name__ == "__main__":
    unittest.main()
