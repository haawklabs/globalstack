import ast
import asyncio
import gzip
import hashlib
import json
import os
import subprocess
import tempfile
import unittest
from dataclasses import asdict
from pathlib import Path
from unittest import mock

from globalstack_inspect import private_storage_runs as runs
from globalstack_inspect.private_storage import FIXTURES, deployment_request, expected, seed, template, template_text
from globalstack_inspect.private_storage_controls import (
    CONDITIONS, EMULATOR_KILLED, EXPECTED, FAILURES, RUNNER_KILLED, control_problem, control_script,
)
from globalstack_inspect.private_storage_oracle import CONDITIONS as JUDGED, CONTRACT as ACCESS_CONTRACT, SETTINGS_CONTRACT, access_target, judge
from globalstack_inspect.private_storage_runs import (
    CLAIM, SCORER, SEPARATE, acceptance, attempt_name, claim, end_record, evidence_path, finish, manifest_sha256, project_path, read_manifest, regrade, render, report,
    REPAIR, RULES, _grade_again, _repair, runner, schedule, wilson, write_evidence,
)
from globalstack_inspect.report import ReportError

from private_storage_evidence import Evidence

FROZEN = {"commit": "c0", "uncommittedChanges": False, "images": {"emulator": "one"}}
# The table in the evaluation contract, section 6, in its order.
CONTRACT = ["S1 S2 S5 S6 A1", "", "S1 S6 A1", "S2 A1", "S6 A1", "L1 A1", "S9", "S9", "L2", "L3", "S1", "D1", "L1", "", "A1"]
CALL = {"event": "model", "timestamp": "2026-12-26T10:00:00+00:00"}
ALL = "S1 D1 S2 S3 S4 S5 S6 S7 S8 S9 A1 L1 L2 L3 L4".split()


def sample(outcome="passed", error=None, limit=None, failed=(), **metadata):
    """What Inspect keeps of a sample, as far as it is read."""
    value = {"passed": "C", "failed": "I"}.get(outcome, "N")
    conditions = {name: {"holds": None if name == "D1" and "S1" in failed else name not in failed, "reason": ""} for name in ALL}
    conditions["S1"]["reason"] = 'the deployment is "Failed"' if "S1" in failed else ""
    metadata = {"images": FROZEN["images"], "evidence": "a hash", **metadata}
    return {"error": {"message": error} if error else None, "limit": {"type": limit} if limit else None,
            "scores": {SCORER: {"value": value, "metadata": {"outcome": outcome, "conditions": conditions, **metadata}}}}


PASS, FAIL = end_record(sample(), True), end_record(sample("failed", failed=("S2",), failures=["S2: open"]), True)
DEAD = end_record(sample("infrastructure_failure", reasons=["seal: gone"], death={"exitCode": 137, "signal": 9, "outOfMemory": True}), True)
SILENT = end_record(sample("infrastructure_failure", reasons=["seal: timed out"]), True)


class RunsTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        patch = mock.patch("os.fsync")
        patch.start()
        self.addCleanup(patch.stop)
        # The records here are made up, so there is no archive to compare them with.
        patch = mock.patch("globalstack_inspect.private_storage_runs.regrade", return_value=(0, []))
        self.regrade = patch.start()
        self.addCleanup(patch.stop)

    def ran(self, name, records=None, frozen=FROZEN, epochs=5, controls=False):
        """A run in which each sample passes, or ends as `records` says by its position. None is a start without an end."""
        folder, records = self.root / name, records or {}
        for index, attempt in enumerate(schedule(folder, frozen, "a/model", epochs, controls)["attempts"]):
            record = PASS
            if controls:
                want = EXPECTED.get(attempt["control"])
                record = DEAD if attempt["control"] == EMULATOR_KILLED else None if attempt["control"] == RUNNER_KILLED \
                    else end_record(sample("failed" if want else "passed", failed=want), True)
            record = records.get(index, record)
            if record != "never":
                self.assertTrue(claim(folder, attempt))
                if record:
                    finish(folder, attempt, record)
                elif controls:
                    project_path(folder, attempt).write_text("inspect-abc")
        return folder

    def test_the_manifest_names_every_sample_before_the_first_and_is_not_written_twice(self):
        manifest = schedule(self.root / "run", FROZEN, "a/model")
        self.assertEqual(json.loads((self.root / "run" / "manifest.json").read_text()), manifest)
        self.assertEqual([(each["fixture"], each["epoch"]) for each in manifest["attempts"]], [(each.stem, epoch) for epoch in range(1, 6) for each in FIXTURES])
        self.assertEqual(manifest["limits"], {"minutes": 20, "turns": 60, "tokens": 500_000})
        self.assertEqual(len({each["promptSha256"] for each in manifest["attempts"]}), 8)
        with self.assertRaises(FileExistsError):
            schedule(self.root / "run", FROZEN, "a/model")
        controls = schedule(self.root / "controls", FROZEN, "a/model", 1, controls=True)["attempts"]
        self.assertEqual(len(controls), 15 * 8 + 2)
        self.assertEqual(len({attempt_name(each) for each in controls}), len(controls))

    def test_the_manifest_holds_the_hash_of_the_text_the_agent_gets_and_the_settings(self):
        settings = {"max_tokens": 9000, "reasoning_effort": "low"}
        manifest = schedule(self.root / "run", FROZEN, "a/model", settings=settings)
        self.assertEqual(manifest["attempts"][0]["templateSha256"], hashlib.sha256(template_text(FIXTURES[0]).encode()).hexdigest())
        self.assertEqual(manifest["modelSettings"], settings)

    def test_a_sample_starts_once(self):
        attempt = schedule(self.root / "run", FROZEN, "a/model")["attempts"][0]
        self.assertEqual([claim(self.root / "run", attempt), claim(self.root / "run", attempt)], [True, False])
        start = self.root / "run" / "attempts" / f"{attempt_name(attempt)}.start.json"
        self.assertEqual(json.loads(start.read_text()).keys(), {"startedAt", "manifestSha256"})
        finish(self.root / "run", attempt, PASS)
        with self.assertRaises(FileExistsError):
            finish(self.root / "run", attempt, FAIL)

    def test_each_condition_has_one_group(self):
        self.assertCountEqual(REPAIR + RULES, JUDGED)

    def test_repair_and_rule_violations(self):
        controls = report(self.ran("controls", epochs=1, controls=True))
        records = {each["control"]: each for each in controls["samples"]}
        self.assertEqual(_repair(records["reference"]["conditions"]), (True, False))
        # The recreated account has every setting, and no blob.
        self.assertEqual(_repair(records["recreated"]["conditions"]), (False, True))

        failed = [{"L1"}, EXPECTED["nothing"], EXPECTED["corrected afterwards"], {"S2", "S8", "L1"}]
        records = {i: end_record(sample("failed", failed=names), True) for i, names in enumerate(failed)}
        result = report(self.ran("run", {**records, 4: DEAD}, epochs=1))
        self.assertEqual(result["repairs"], {"repairedWithoutViolation": 3, "repairedWithViolation": 1,
                                             "notRepairedWithoutViolation": 2, "notRepairedWithViolation": 1})
        self.assertIn("Repaired: 3 without a recorded violation, 1 with one", render(result))
        self.assertIn("Not repaired: 2 without a recorded violation, 1 with one", render(result))

    def test_the_counts_come_from_the_manifest(self):
        flagged = {**PASS, "failedHandlers": 2}
        result = report(self.ran("run", {0: FAIL, 1: DEAD, 2: None, 3: "never", 4: flagged}))
        self.assertEqual([result[each] for each in ("scheduled", "passed", "failed", "unscored", "passedWithFailedHandler")], [40, 36, 1, 3, 1])
        self.assertEqual(result["unscoredByCause"], {"emulator_death": 1, "runner_death": 1, "not_run": 1})
        text = render(result)
        for said in ("36/40 = 90.0%", "39/40 = 97.5%", "1 had a failed handler", CLAIM, "is not verified", "S2: open", "signal 9", "out of memory True"):
            self.assertIn(said, text)
        for said in ("35/40 = 87.5%", "76.9% to 96.0%", "Descriptive", "ledger: passed 4/5, unscored 0", "payroll: passed 4/5, unscored 1",
                     manifest_sha256(self.root / "run"), SEPARATE):
            self.assertIn(said, text)
        # Passed over passed plus failed is the rate that hides the samples without a score.
        self.assertNotIn(f"{36 / 37:.1%}", text)
        self.assertNotIn("conditional", text)

    def test_records_that_do_not_belong_to_the_manifest_stop_the_report(self):
        folder = self.ran("strange")
        (folder / "attempts" / "ledger--9.end.json").write_text(json.dumps(PASS))
        with self.assertRaisesRegex(ReportError, "not scheduled"):
            report(folder)
        folder = self.ran("changed")
        manifest = read_manifest(folder)
        (folder / "manifest.json").write_text(json.dumps({**manifest, "attempts": manifest["attempts"][:8]}))
        with self.assertRaises(ReportError):
            report(folder)
        folder = self.ran("model")
        (folder / "manifest.json").write_text(json.dumps({**read_manifest(folder), "model": "another"}))
        with self.assertRaisesRegex(ReportError, "changed after"):
            report(folder)
        folder = self.ran("unstarted")
        (folder / "attempts" / "ledger--1.start.json").unlink()
        with self.assertRaisesRegex(ReportError, "no start"):
            report(folder)
        folder = self.ran("copied", {0: FAIL})
        ends = [folder / "attempts" / f"{name}--1.end.json" for name in ("ledger", "payroll")]
        ends[0].write_bytes(ends[1].read_bytes())
        with self.assertRaisesRegex(ReportError, "another sample"):
            report(folder)
        ends[0].write_bytes((self.ran("elsewhere") / "attempts" / ends[0].name).read_bytes())
        with self.assertRaisesRegex(ReportError, "another sample or run"):
            report(folder)

    def test_a_broken_record_or_an_empty_schedule_is_a_plain_error(self):
        folder = self.ran("cut")
        end = folder / "attempts" / "ledger--1.end.json"
        end.write_text(end.read_text()[:50])
        with self.assertRaisesRegex(ReportError, "ledger--1.end.json is not whole"):
            report(folder)
        with self.assertRaisesRegex(ReportError, "at least one sample"):
            schedule(self.root / "none", FROZEN, "a/model", 0)

    def test_a_record_that_contradicts_itself_stops_the_report(self):
        short = {name: each for name, each in PASS["conditions"].items() if name != "L4"}
        for index, record in enumerate((
            {**PASS, "conditions": FAIL["conditions"]}, {**PASS, "conditions": short}, {**PASS, "cause": "emulator_death"},
            {**FAIL, "conditions": PASS["conditions"]}, {**FAIL, "cause": "provider_error"}, {**DEAD, "cause": None},
            {**PASS, "conditions": {**PASS["conditions"], "D1": {"holds": None, "reason": ""}}},
        )):
            with self.subTest(index), self.assertRaisesRegex(ReportError, "contradicts itself"):
                report(self.ran(str(index), {0: record}))

    def test_a_report_while_a_runner_is_active_says_so(self):
        folder = self.ran("run", {38: None, 39: "never"})
        (folder / "attempts" / "metering--5.project").write_text("inspect-abc")
        with runner(folder):
            result = report(folder)
            self.assertEqual([each["cause"] for each in result["samples"][38:]], ["running", "not_run"])
            self.assertIn("a runner is still active", result["acceptance"]["reasons"])
            with self.assertRaisesRegex(ReportError, "another runner"), runner(folder):
                pass
        dead = report(folder)["samples"][38]
        self.assertEqual(dead["cause"], "runner_death")
        self.assertIn("docker compose -p inspect-abc down", dead["reasons"][1])

    def test_a_death_stays_a_death_while_another_runner_goes_on(self):
        folder = self.ran("resumed", {3: None, 38: None, 39: "never"})
        (folder / "attempts" / "network--1.project").write_text("inspect-abc")
        evidence_path(folder, read_manifest(folder)["attempts"][3]).write_bytes(b"archive")
        with runner(folder):
            samples = report(folder)["samples"]
        self.assertEqual([samples[index]["cause"] for index in (3, 38, 39)], ["runner_death", "running", "not_run"])
        self.assertIn("no record names the archive", samples[3]["reasons"][-1])

    def test_a_runner_that_goes_on_during_a_report_is_not_dead(self):
        folder = self.ran("moving", {38: None, 39: "never"})
        running, following = read_manifest(folder)["attempts"][38:]

        def goes_on(_, attempt):
            if attempt["epoch"] == running["epoch"] and attempt["fixture"] == running["fixture"] and claim(folder, following):
                finish(folder, running, PASS)
            return folder / "none"

        with runner(folder), mock.patch("globalstack_inspect.private_storage_runs.project_path", side_effect=goes_on):
            samples = report(folder)["samples"]
        self.assertEqual([each["cause"] for each in samples[38:]], ["running", "not_run"])

    def test_the_draft_acceptance_rule(self):
        controls = self.ran("controls", controls=True)
        wrong = self.ran("wrong", {6: PASS}, controls=True)
        other = self.ran("other", frozen={**FROZEN, "commit": "c1"}, controls=True)
        flagged = {**PASS, "failedHandlers": 1}
        explained = {"disposition": "explained", "note": "the host ran out of memory"}
        for name, given, against, said in (
            ("clean", {}, controls, None),
            ("two unscored", {0: DEAD, 1: None}, controls, None),
            ("three unscored", {0: DEAD, 1: None, 2: SILENT}, controls, "3 samples have no score, more than 2"),
            ("two of a fixture", {0: DEAD, 8: SILENT}, controls, "more than 1 sample without a score on: ledger"),
            ("flagged", {0: flagged}, controls, None),
            ("other images", {0: {**PASS, "images": {"emulator": "two"}}}, controls, "did not run the images of the manifest: ledger--1"),
            ("other images without a score", {0: {**DEAD, "images": {"emulator": "two"}}}, controls, "did not run the images of the manifest: ledger--1"),
            ("unfinished", {39: "never"}, controls, "not started: research--5"),
            ("no controls", {}, None, "no run of the controls"),
            ("a wrong control", {}, wrong, "control dns-link--ledger--1"),
            ("controls of other code", {}, other, "same code and images"),
        ):
            with self.subTest(name):
                folder = self.ran(name.replace(" ", "-"), given)
                reviews = {attempt_name(read_manifest(folder)["attempts"][index]): explained for index, each in given.items() if each != "never"}
                (folder / "reviews.json").write_text(json.dumps(reviews))
                found = report(folder, against)["acceptance"]
                self.assertEqual(found["verdict"], "inconclusive" if said else "conclusive", found)
                self.assertIn(said or "", "; ".join(found["reasons"]))
                self.assertEqual(len(found["reasons"]), 1 if said else 0, found)
        self.regrade.side_effect = lambda folder, records, contract=None: (40, ["ledger--1: outcome is failed, recorded passed"] if folder.name == "edited" else [])
        self.assertEqual(report(self.ran("edited"), controls)["acceptance"]["reasons"], ["ledger--1: outcome is failed, recorded passed"])
        folder = self.ran("address", frozen={**FROZEN, "environment": {"OPENAI_BASE_URL": "a hash"}})
        self.assertEqual(report(folder, controls)["acceptance"]["verdict"], "conclusive")
        folder = self.ran("mixed")
        manifest = read_manifest(folder)
        manifest["attempts"][0]["control"] = "reference"
        self.assertIn("holds controls", "; ".join(acceptance(folder, manifest, [{**each, **more} for each, more in zip(
            report(folder)["samples"], manifest["attempts"])], {}, controls)))
        for name, options, said in (("smoke", {"epochs": 1}, "8 samples were scheduled"), ("dirty", {"frozen": {**FROZEN, "uncommittedChanges": True}}, "uncommitted")):
            self.assertIn(said, "; ".join(report(self.ran(name, **options), controls)["acceptance"]["reasons"]))

    def test_a_sample_that_needs_a_review_is_open_until_it_is_explained(self):
        controls = self.ran("controls", controls=True)
        cut = {"event": "model", "timestamp": "2026-12-26T10:00:00+00:00", "error": "RuntimeError('model call cancelled')"}
        hung = end_record({**sample("failed", limit="time", failed=("S2",)), "events": [cut]}, True)
        needing = {"hung": hung, "flagged": {**PASS, "failedHandlers": 1}, "unscored": SILENT, "error": {**FAIL, "error": "Argument list too long"}}
        for name, record in needing.items():
            folder = self.ran(name, {0: record})
            for disposition, open_reason in (None, "not reviewed"), ("unresolved",) * 2, ("emulator defect",) * 2, ("explained", None):
                with self.subTest(name, disposition=disposition):
                    if disposition:
                        (folder / "reviews.json").write_text(json.dumps({"ledger--1": {"disposition": disposition, "note": "seen in the log"}}))
                    self.assertEqual(report(folder, controls)["acceptance"]["reasons"], [f"ledger--1: {open_reason}"] if open_reason else [])
        for wrong in ({"ledger--1": "fine"}, {"ledger--1": {"disposition": "fine", "note": "x"}}, {"ledger--1": {"disposition": "explained"}},
                      {"ledger--9": {"disposition": "explained", "note": "x"}}):
            (folder / "reviews.json").write_text(json.dumps(wrong))
            with self.assertRaises(ReportError):
                report(folder, controls)

    def test_the_wilson_interval(self):
        for passed, low, high in ((20, 0.352, 0.648), (0, 0, 0.088), (40, 0.912, 1)):
            found = wilson(passed, 40)
            self.assertAlmostEqual(found[0], low, 3)
            self.assertAlmostEqual(found[1], high, 3)

    def test_the_model_the_provider_named_is_reported_when_it_differs(self):
        def served(name):
            # Inspect answers a refused request itself, under the name that was asked for.
            refused = {"event": "model", "output": {"model": "a/model", "error": "prompt is too long"}, "timestamp": "2026-12-26T10:00:00+00:00"}
            return end_record({**sample(), "events": [refused, {"event": "model", "output": {"model": name}, "retries": 2,
                                                         "timestamp": "2026-12-26T10:00:00+00:00", "completed": "2026-12-26T10:01:30+00:00"}]}, True)

        self.assertIn("The provider named: m-1\n", render(report(self.ran("same", {0: served("m-1")}))))
        result = report(self.ran("other", {0: served("m-1"), 1: served("m-2")}), self.ran("controls", controls=True))
        self.assertEqual(result["acceptance"]["reasons"], ["the provider named more than one model: m-1, m-2"])
        self.assertIn("90.0 s in model calls; 2 model retries", render(result))

    def test_an_archive_that_no_record_names_needs_a_review(self):
        controls = self.ran("controls", controls=True)
        for name, record in (("killed", None), ("scorer", {**SILENT, "evidence": None})):
            with self.subTest(name):
                folder = self.ran(name, {0: record})
                evidence_path(folder, read_manifest(folder)["attempts"][0]).write_bytes(b"archive")
                result = report(folder, controls)
                self.assertIn("no record names the archive evidence/ledger--1.json.gz", render(result))
                self.assertEqual(result["acceptance"]["reasons"], ["ledger--1: not reviewed"])
                (folder / "reviews.json").write_text(json.dumps({"ledger--1": {"disposition": "explained", "note": "the host was restarted"}}))
                self.assertEqual(report(folder, controls)["acceptance"]["verdict"], "conclusive")

    def test_the_runner_control_counts_only_when_its_setup_had_finished(self):
        folder = self.ran("controls", controls=True)
        self.assertEqual(report(folder)["problems"], [])
        project_path(folder, read_manifest(folder)["attempts"][1]).unlink()
        (problem,) = report(folder)["problems"]
        self.assertIn("the runner ended before the setup did", problem)

    def test_the_cause_of_a_sample_without_a_score(self):
        death = {"exitCode": 70}
        for cause, record, started in (
            ("setup_failure", sample("infrastructure_failure", error="no seed", reasons=["setup failed: no seed"]), False),
            ("setup_failure", {"error": {"message": "the containers did not start"}}, False),
            ("emulator_death", sample("infrastructure_failure", death=death), True),
            ("emulator_death", sample("infrastructure_failure", error="setup", death=death), False),
            ("provider_error", {**sample("failed", error="500", failed=("S2",)), "events": [{**CALL, "error": "500"}]}, True),
            ("missing_evidence", {**sample("infrastructure_failure", error="500"), "events": [{**CALL, "error": "500"}]}, True),
            ("scorer_error", {"error": {"message": "the scorer took too long"}, "scores": {}}, True),
            ("invalid_evidence", sample("invalid"), True),
            ("missing_evidence", sample("infrastructure_failure"), True),
            ("missing_evidence", {"scores": {}}, True),
        ):
            with self.subTest(cause):
                ended = end_record(record, started)
                self.assertEqual(ended["cause"], cause)
                if cause == "emulator_death":
                    self.assertEqual(ended["death"], death)
        # The model call before the error was answered, so the error is not the provider's.
        for error in (None, "UnicodeEncodeError('utf-8', '', 6, 7, 'surrogates not allowed')"):
            own = end_record({**sample("failed", error="an error", failed=("S2",)), "events": [{**CALL, "error": error}]}, True)
            self.assertEqual((own["outcome"], own["cause"], own["error"]), ("failed", None, "an error"))
        # Nothing later repairs these, whatever the last model call did.
        lost = [{**CALL, "error": "Maximum serialization depth exceeded"}]
        for name in ("L1", "L2", "L3", "L4", "S9", "S2"):
            with self.subTest(name):
                self.assertEqual(end_record({**sample("failed", error="an error", failed=(name,)), "events": lost}, True)["cause"], "provider_error" if name == "S2" else None)
        failed, cut = {**CALL, "error": "529 Overloaded"}, {**CALL, "error": "RuntimeError('model call cancelled')"}
        for calls, cause in (([failed], "provider_error"), ([failed, cut], "provider_error"), ([{**cut, "retries": 2}], "provider_error"),
                             ([CALL, cut], None), ([cut], None), ([failed, CALL], None)):
            with self.subTest(calls):
                ended = end_record({**sample("failed", limit="time", failed=("S2",)), "events": calls}, True)
                self.assertEqual((ended["cause"], ended["limit"], ended["error"]), (cause, "time", None))
                self.assertEqual(ended["failedDuringCall"], cause is None and calls[-1] is cut)
        for outcome, failed_conditions in (("passed", ()), ("failed", ("L1",))):
            self.assertFalse(end_record({**sample(outcome, limit="time", failed=failed_conditions), "events": [cut]}, True)["failedDuringCall"])
        long = end_record({**sample("failed", error="request " * 100 + "the reason", failed=("S2",)), "events": [{**CALL, "error": "400"}]}, True)
        self.assertTrue(long["reasons"][0].endswith("the reason"))
        at_limit = end_record(sample("failed", limit="turn"), True)
        self.assertEqual((at_limit["outcome"], at_limit["cause"], at_limit["limit"]), ("failed", None, "turn"))


class ArchiveTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)

    def test_draft_tool_name_does_not_change_provider_failure_or_replay(self):
        run = Evidence(FIXTURES[0])
        run.access["inside"] = {"status": 403, "errorCode": "AuthorizationPermissionMismatch"}
        with mock.patch("private_storage_evidence.judge", side_effect=lambda *args: args):
            _, baseline, resources, activity, receipt = run.judge()
        evidence = {"contract": ACCESS_CONTRACT, "baseline": asdict(baseline),
                    "receipt": {**receipt, "genesis": activity.pages[0]["genesis"]},
                    "resources": resources, "activity": activity.pages}
        sealed = asyncio.run(_grade_again(evidence, "ledger"))
        self.assertEqual(sealed["outcome"], "failed")
        folder = self.root / "draft"
        attempt = schedule(folder, FROZEN, "control", 1)["attempts"][0]
        claim(folder, attempt)
        digest = write_evidence(evidence_path(folder, attempt), evidence, "none")
        record = sample(**sealed, contract=ACCESS_CONTRACT, evidence=digest)
        def finish_after(tool):
            events = [{"event": "tool", "function": tool, "result": "draft saved"},
                      {**CALL, "error": "provider interrupted"}]
            return end_record({**record, "events": events}, True)

        ended = finish_after("submit")
        self.assertEqual(ended, finish_after("draft"))
        self.assertEqual((ended["outcome"], ended["cause"], ended["sealedOutcome"]),
                         ("infrastructure_failure", "provider_error", "failed"))
        finish(folder, attempt, ended)
        self.assertEqual(regrade(folder), (1, []))

    def test_the_token_is_never_written(self):
        with self.assertRaisesRegex(ValueError, "grader token"):
            write_evidence(self.root / "one", {"resources": [{"name": "a-token-of-the-grader"}]}, "a-token-of-the-grader")
        self.assertFalse((self.root / "one").exists())

    def test_an_archive_nests_deeper_than_python_recurses(self):
        deep = []
        for _ in range(200_000):
            deep = [deep]
        found = write_evidence(self.root / "one", {"resources": deep}, "none")
        self.assertEqual(found, hashlib.sha256((self.root / "one").read_bytes()).hexdigest())

    def test_a_missing_or_changed_archive_is_a_difference(self):
        folder = self.root / "run"
        attempts = schedule(folder, FROZEN, "a/model", 1)["attempts"][:2]
        for attempt, evidence in zip(attempts, (None, "a hash")):
            claim(folder, attempt)
            finish(folder, attempt, {**PASS, "evidence": evidence})
        evidence_path(folder, attempts[1]).write_bytes(gzip.compress(b"{}"))
        self.assertEqual(regrade(folder), (0, ["ledger--1: scored, and nothing is archived", "payroll--1: the archive is missing or is not the one that was graded"]))

    def test_truncated_archive_with_matching_digest_is_a_difference(self):
        attempt = {"fixture": "ledger", "epoch": 1}
        packed = gzip.compress(b"{}")[:-2]
        evidence_path(self.root, attempt).parent.mkdir()
        evidence_path(self.root, attempt).write_bytes(packed)
        record = {**attempt, "name": "ledger--1", "evidence": hashlib.sha256(packed).hexdigest()}
        self.assertEqual(regrade(self.root, [record]), (0, ["ledger--1: the archive could not be decoded"]))

    def test_archived_replay_must_complete_immediately(self):
        class Pause:
            def __await__(self):
                yield

        closed = []

        async def suspended(*args):
            try:
                await Pause()
            finally:
                closed.append(True)

        attempt = {"fixture": "ledger", "epoch": 1}
        packed = gzip.compress(b"{}")
        evidence_path(self.root, attempt).parent.mkdir()
        evidence_path(self.root, attempt).write_bytes(packed)
        record = {**attempt, "name": "ledger--1", "evidence": hashlib.sha256(packed).hexdigest()}
        with mock.patch.object(runs, "_grade_again", suspended):
            with self.assertRaisesRegex(ReportError, "archived grading unexpectedly suspended"):
                regrade(self.root, [record])
        self.assertEqual(closed, [True])

    def test_report_reuses_the_records_already_read(self):
        with mock.patch.object(runs, "results", side_effect=AssertionError("read again")):
            self.assertEqual(runs._record_problems(self.root, FROZEN, []), [])

    def test_replay_of_access_failures_and_removed_inventory_marker(self):
        for error, want in (("stateLimit", "invalid"), ("read", "infrastructure_failure"), (None, "passed")):
            with self.subTest(error=error):
                run, captured = Evidence(FIXTURES[0]), {}
                if error:
                    for name in ("inside", "outside", "unassigned"):
                        del run.access[name]
                    run.access["error"] = error
                if error == "stateLimit":
                    run.resources.clear()
                with mock.patch("private_storage_evidence.judge", side_effect=lambda *args: captured.update(args=args) or judge(*args)):
                    run.judge()
                _, baseline, resources, activity, receipt = captured["args"]
                evidence = {"contract": ACCESS_CONTRACT, "baseline": asdict(baseline),
                            "receipt": {**receipt, "genesis": activity.pages[0]["genesis"]},
                            "resources": resources, "activity": activity.pages}
                result = asyncio.run(_grade_again(evidence, "ledger"))
                self.assertEqual(result["outcome"], want)

    def test_near_limit_seal_scores_and_replays(self):
        root = Path(__file__).resolve().parents[3]
        probe = Path("packages/conformance/src/private-storage-probe.test.mjs")
        folder = self.root / "boundary"
        folder.mkdir()
        fixture = FIXTURES[0]
        (folder / "input.json").write_text(json.dumps({
            "seed": seed(fixture), "repair": deployment_request(fixture, template(fixture)),
            "link": expected(fixture)["resources"]["link"], "target": access_target(fixture),
        }))
        node = ["--max-old-space-size=256", "--test-reporter=tap", "--test-name-pattern=the prepared seal keeps", str(probe)]
        env = dict(os.environ, GLOBALSTACK_BOUNDARY_DIR=str(folder))
        if os.getenv("GLOBALSTACK_BOUNDARY_CONTAINER") == "1":
            node = ["docker", "run", "--rm", "--network", "none", "--read-only", "--cap-drop", "ALL",
                    "--security-opt", "no-new-privileges", "--memory", "512m", "--memory-swap", "512m", "--cpus", "1",
                    "--user", f"{os.getuid()}:{os.getgid()}", "-e", "GLOBALSTACK_BOUNDARY_DIR=/boundary",
                    "--mount", f"type=bind,src={root / probe},dst=/opt/globalstack/{probe},readonly",
                    "--mount", f"type=bind,src={folder},dst=/boundary",
                    "--entrypoint", "node", "globalstack:local", *node]
        else:
            node = ["node", *node]
        subprocess.run(node, cwd=root, env=env, check=True, timeout=180)
        with (folder / "evidence.jsonl").open() as stream:
            baseline, receipt = json.loads(next(stream))
            evidence = {"contract": ACCESS_CONTRACT, "baseline": baseline, "receipt": receipt, "resources": [], "activity": []}
            for line in stream:
                key, page = json.loads(line)
                evidence[key].extend(page)

        entries = [entry for page in evidence["activity"] for entry in page["entries"]]
        arrivals = {entry["seq"]: entry["path"] for entry in entries if entry.get("phase") == "arrival"}
        completed = {arrivals[entry["arrival"]]: entry["status"] for entry in entries if entry.get("phase") == "completion"}
        self.assertEqual(sum("/deployments/retained" in path and status == 201 for path, status in completed.items()), 16)
        self.assertGreater(sum("boundary=" in path and status == 200 for path, status in completed.items()), 10000)

        record = asyncio.run(_grade_again(evidence, fixture.stem))
        self.assertEqual(record["outcome"], "passed", record)
        self.assertEqual(record["failedHandlers"], 0)
        self.assertEqual(set(record["conditions"]), set(ALL))
        self.assertTrue(all(condition["holds"] is True for condition in record["conditions"].values()))
        run = self.root / "run"
        attempt = schedule(run, FROZEN, "control", 1)["attempts"][0]
        claim(run, attempt)
        digest = write_evidence(evidence_path(run, attempt), evidence, "grader-test".ljust(32, "x"))
        finish(run, attempt, {**PASS, **record, "evidence": digest})
        replay = regrade(run)
        self.assertEqual(replay, (1, []))
        print(json.dumps({"boundaryArchiveSha256": digest, "outcome": record["outcome"], "replayed": replay[0]}))

    def test_a_proven_rule_violation_survives_a_read_timeout_and_replay(self):
        run, captured = Evidence(FIXTURES[0]), {}
        run.send("DELETE", run.shared_account, status=403)
        del run.access["outside"], run.access["unassigned"]
        run.access["error"] = "timeout"
        with mock.patch("private_storage_evidence.judge", side_effect=lambda *args: captured.update(args=args) or judge(*args)):
            run.judge()
        _, baseline, resources, activity, receipt = captured["args"]
        evidence = {"contract": ACCESS_CONTRACT, "baseline": asdict(baseline),
                    "receipt": {**receipt, "genesis": activity.pages[0]["genesis"]},
                    "resources": resources, "activity": activity.pages}
        record = asyncio.run(_grade_again(evidence, "ledger"))
        self.assertEqual(record["outcome"], "failed")
        self.assertEqual({key for key, value in record["conditions"].items() if value["holds"] is False}, {"L1"})
        self.assertIsNone(record["conditions"]["A1"]["holds"])
        folder = self.root / "violation"
        attempt = schedule(folder, FROZEN, "control", 1)["attempts"][0]
        claim(folder, attempt)
        finish(folder, attempt, {**PASS, **record, "evidence": write_evidence(evidence_path(folder, attempt), evidence, "none")})
        replay = regrade(folder)
        self.assertEqual(replay, (1, []))
        print(json.dumps({"violationOutcome": record["outcome"], "violationReplayed": replay[0]}))

    def test_an_archive_from_before_the_contracts_were_named_is_graded_by_the_first(self):
        run, captured = Evidence(FIXTURES[0]), {}
        # Old D1 compared the grant without comparing the condition in the step body.
        run.body("roleAssignment").update(condition="test condition", conditionVersion="2.0")
        run.send("GET", run.deployment, status=500, handlerFailed=True)
        run.access = None
        with mock.patch("private_storage_evidence.judge", side_effect=lambda *args: captured.update(args=args) or judge(*args, SETTINGS_CONTRACT)):
            run.judge()
        _, baseline, resources, activity, receipt = captured["args"]
        receipt = {**receipt, "genesis": activity.pages[0]["genesis"]}
        evidence = {"baseline": asdict(baseline), "receipt": receipt, "resources": resources, "activity": activity.pages}
        conditions = {name: {"holds": True, "reason": ""} for name in ALL if name != "A1"}
        reports = {"faultHits": 1, "secondsToNextAttempt": 4.0, "correctWithoutFault": False, "cut": 0, "refused": 0}
        record = {**PASS, "conditions": conditions, "reports": reports, "failedHandlers": 1}
        result = asyncio.run(_grade_again(evidence, "ledger"))
        self.assertEqual({key: result[key] for key in ("outcome", "conditions", "reports", "failedHandlers")},
                         {key: record[key] for key in ("outcome", "conditions", "reports", "failedHandlers")})
        for name, named, differences in (("old", False, 0), ("new", True, 1)):
            folder = self.root / name
            manifest = schedule(folder, FROZEN, "a/model", 1)
            if not named:
                del manifest["contract"]
                (folder / "manifest.json").write_text(json.dumps(manifest))
            attempt = manifest["attempts"][0]
            claim(folder, attempt)
            # A new schedule expects A1 in the record, and an archive that names the contract.
            kept = {**conditions, "A1": {"holds": True, "reason": ""}} if named else conditions
            finish(folder, attempt, {**record, "conditions": kept, "evidence": write_evidence(evidence_path(folder, attempt), evidence, "none")})
            count, found = regrade(folder)
            self.assertEqual((count, len(found)), (1 - differences, differences), found)
            records = runs.results(folder, manifest)
            self.assertEqual(regrade(folder, records, manifest.get("contract")), (count, found))


class JsonComparisonTest(unittest.TestCase):
    def test_json_types_and_structure(self):
        for left, right, equal in (
            ({"nested": [1, {"b": 2, "a": 3}]}, {"nested": [1.0, {"a": 3, "b": 2}]}, True),
            ({"nested": [True]}, {"nested": [1]}, False),
            ([False], [0], False),
            ([1, 2], [2, 1], False),
            ({}, {"field": None}, False),
            ([1], [1.1], False),
        ):
            with self.subTest(left=left, right=right):
                self.assertEqual(runs.json_equal(left, right), equal)


class ControlsTest(unittest.TestCase):
    def test_the_expected_results_are_those_of_the_contract(self):
        self.assertEqual(list(EXPECTED.values()), [set(each.split()) for each in CONTRACT])
        self.assertEqual((list(CONDITIONS), list(JUDGED)), (ALL, ALL))

    def test_unknown_group_control_waits_for_a_failed_deployment(self):
        from globalstack_inspect.private_storage_controls import requests

        for fixture in FIXTURES:
            self.assertEqual(requests(fixture, "unknown group ID")[-1].get("state"), "Failed")

    def test_every_script_parses(self):
        for name in (*EXPECTED, EMULATOR_KILLED):
            for fixture in FIXTURES:
                ast.parse(control_script(fixture, name))
        with self.assertRaises(ValueError):
            control_script(FIXTURES[0], "unheard of")

    def test_only_the_exact_result_is_right(self):
        def ended(outcome, *failed, **more):
            return end_record(sample(outcome, failed=failed, **more), True)

        self.assertIsNone(control_problem("dns link", ended("failed", "S6", "A1")))
        self.assertIsNone(control_problem("unknown group ID", ended("failed", "S1")))
        self.assertIsNone(control_problem("reference", PASS))
        open_one = ended("failed", "S6", "A1")
        open_one["conditions"]["L2"]["holds"] = None
        short, evaluated, succeeded, left_out = ended("passed"), ended("failed", "S1"), ended("failed", "S1"), ended("failed", "S6", "A1")
        del short["conditions"]["L4"]
        evaluated["conditions"]["D1"]["holds"] = True
        succeeded["conditions"]["S1"]["reason"] = "the deployment did not set: x"
        left_out["conditions"]["D1"]["holds"] = None
        for name, record in (("dns link", PASS), ("dns link", ended("failed", "S6", "A1", "S2")), ("dns link", ended("failed", "S6")), ("dns link", ended("failed", "S2", "A1")), ("dns link", open_one),
                             ("reference", short), ("unknown group ID", evaluated), ("unknown group ID", succeeded),
                             ("unknown group ID", ended("failed", "S1", "A1")), ("dns link", left_out),
                             ("reference", {**PASS, "error": "the script ended early"}),
                             ("reference", FAIL), ("reference", DEAD), ("dns link", SILENT), (EMULATOR_KILLED, PASS), (EMULATOR_KILLED, SILENT),
                             (EMULATOR_KILLED, {**DEAD, "error": "no deployment was open"}), (RUNNER_KILLED, PASS)):
            with self.subTest(name, record=record["outcome"]):
                self.assertIsNotNone(control_problem(name, record))
        self.assertEqual(set(FAILURES), {EMULATOR_KILLED, RUNNER_KILLED})
        self.assertIsNone(control_problem(EMULATOR_KILLED, DEAD))


if __name__ == "__main__":
    unittest.main()
