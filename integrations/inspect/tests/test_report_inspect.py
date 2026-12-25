import importlib.util
import json
import os
import tempfile
import unittest

HAVE_INSPECT = importlib.util.find_spec("inspect_ai") is not None

if HAVE_INSPECT:
    from inspect_ai import Task, eval_retry, task
    from inspect_ai.dataset import Sample
    from inspect_ai.scorer import Score, Target, accuracy, scorer
    from inspect_ai.solver import Generate, TaskState, solver

    from globalstack_inspect import ReportError, read_log, report, run_scored

    VALUES = {"passed": "C", "failed": "I", "invalid": "N", "infrastructure_failure": "N"}

    @solver
    def scripted():
        async def solve(state: TaskState, generate: Generate) -> TaskState:
            if state.metadata["raise"]:
                raise RuntimeError("the solver broke")
            return state

        return solve

    @scorer(metrics=[accuracy()], name="globalstack_state")
    def told():
        async def score(state: TaskState, target: Target) -> Score:
            return Score(value=VALUES[target.text], metadata={"outcome": target.text, "reasons": []})

        return score

    # Registered, because Inspect retries only a task it can build again.
    @task
    def study(name="study"):
        samples = [Sample(id=outcome, input="x", target=outcome, metadata={"raise": False}) for outcome in VALUES]
        samples.append(Sample(id="raised", input="x", target="passed", metadata={"raise": True}))
        return Task(name=name, dataset=samples, solver=scripted(), scorer=told())


@unittest.skipUnless(HAVE_INSPECT, "Inspect is not installed")
class RunScoredTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.options = {"model": "mockllm/model", "display": "none", "log_dir": os.path.join(self.folder.name, "logs")}
        self.manifest_path = os.path.join(self.folder.name, "manifest.json")
        self.umask = os.umask(0)
        os.umask(self.umask)

    def test_every_scheduled_attempt_is_counted_over_two_epochs(self):
        with open(self.manifest_path + ".part", "w", encoding="utf-8") as file:
            file.write("another run's file")
        manifest, (log,) = run_scored([study()], self.manifest_path, epochs=2, **self.options)
        with open(self.manifest_path, encoding="utf-8") as file:
            self.assertEqual(json.load(file), manifest)
        self.assertEqual(manifest["evalIds"], {"study": log.eval.eval_id})
        self.assertEqual(os.stat(self.manifest_path).st_mode & 0o777, 0o666 & ~self.umask)
        self.assertEqual(sorted(os.listdir(self.folder.name)), ["logs", "manifest.json", "manifest.json.part"])
        with open(self.manifest_path + ".part", encoding="utf-8") as file:
            self.assertEqual(file.read(), "another run's file")
        self.assertEqual([log.eval.config.fail_on_error, log.eval.config.score_on_error, log.eval.config.retry_on_error], [False, True, 0])
        result = report(manifest, [read_log(log.location)])
        # A sample that raised is scored by Inspect as passed here; the report does not take it as a pass.
        raised = [sample for sample in log.samples if sample.id == "raised"]
        self.assertTrue(all(sample.error and sample.scores["globalstack_state"].value == "C" for sample in raised))
        self.assertEqual({key: result[key] for key in ("scheduled", "passed", "failed", "invalid", "infrastructure_failure")},
                         {"scheduled": 10, "passed": 2, "failed": 2, "invalid": 2, "infrastructure_failure": 4})
        self.assertEqual([result["pass_rate"], result["conditional_pass_rate"]], [0.2, 0.5])

    def test_a_retried_log_is_not_a_second_chance(self):
        manifest, (log,) = run_scored([study()], self.manifest_path, **self.options)
        first = read_log(log.location)
        (again,) = eval_retry(log, display="none", log_dir=self.options["log_dir"])
        second = read_log(again.location)
        with self.assertRaises(ReportError):
            report(manifest, [first, second])
        with self.assertRaisesRegex(ReportError, "not the one this run wrote"):
            report(manifest, [second])
        self.assertEqual(report(manifest, [first])["scheduled"], 5)

    def test_a_run_cut_short_and_then_retried_is_not_one_run(self):
        from inspect_ai.log import read_eval_log, write_eval_log

        manifest, (log,) = run_scored([study()], self.manifest_path, **self.options)
        # What a cancelled run leaves: some samples, none of them with an error.
        cut = read_eval_log(log.location)
        cut.samples = [sample for sample in cut.samples if sample.id in ("failed", "invalid")]
        cut.status = "cancelled"
        cut_path = os.path.join(self.folder.name, "cut.eval")
        write_eval_log(cut, cut_path)
        self.assertEqual(report(manifest, [read_log(cut_path)])["infrastructure_failure"], 3)
        (again,) = eval_retry(cut_path, display="none", log_dir=os.path.join(self.folder.name, "retried"))
        self.assertEqual(len(again.samples), 5)
        with self.assertRaisesRegex(ReportError, "not the one this run wrote"):
            report(manifest, [read_log(again.location)])

    def test_the_settings_and_the_manifest_are_not_the_callers(self):
        for option in ("retry_on_error", "fail_on_error", "score_on_error", "limit", "sample_id", "sample_shuffle", "task_retry_attempts", "eval_set_id", "run_samples", "log_samples", "score"):
            with self.assertRaises(ValueError):
                run_scored([study()], self.manifest_path, **self.options, **{option: 1})
        for models in (["mockllm/model", "mockllm/model"], "mockllm/model,mockllm/model"):
            with self.assertRaises(ValueError):
                run_scored([study()], self.manifest_path, **{**self.options, "model": models})
        for tasks in ([], None, study(), [study(), "study"]):
            with self.assertRaises(TypeError):
                run_scored(tasks, self.manifest_path, **self.options)
        self.assertFalse(os.path.exists(self.manifest_path))
        run_scored([study()], self.manifest_path, **self.options)
        with self.assertRaises(FileExistsError):
            run_scored([study()], self.manifest_path, **self.options)

    def test_two_models_named_outside_the_arguments_leave_no_log_that_counts(self):
        from unittest import mock

        options = {key: value for key, value in self.options.items() if key != "model"}
        with mock.patch.dict(os.environ, {"INSPECT_EVAL_MODEL": "mockllm/model,mockllm/model"}):
            manifest, logs = run_scored([study()], self.manifest_path, **options)
        self.assertEqual(len(logs), 2)
        self.assertNotIn("evalIds", manifest)
        for log in logs:
            with self.assertRaises(ReportError):
                report(manifest, [read_log(log.location)])
        self.assertEqual(report(manifest, [])["infrastructure_failure"], 5)

    def test_a_task_that_never_ran_is_counted(self):
        manifest, logs = run_scored([study("one"), study("two")], self.manifest_path, **self.options)
        result = report(manifest, [read_log(logs[0].location)])
        self.assertEqual([result["scheduled"], result["passed"], result["infrastructure_failure"]], [10, 1, 7])
        self.assertEqual(result["tasks"][logs[1].eval.task]["infrastructure_failure"], 5)


if __name__ == "__main__":
    unittest.main()
