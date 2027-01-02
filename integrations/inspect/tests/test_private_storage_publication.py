import contextlib
import gzip
import hashlib
import io
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

from globalstack_inspect import private_storage_publication as publication, private_storage_runs
from globalstack_inspect.private_storage_oracle import Finding
from globalstack_inspect.private_storage_publication import PublicationError, summary, usage_totals, verify_publication
from globalstack_inspect.private_storage_runs import manifest_sha256, results

INSPECT = Path(__file__).resolve().parents[1]
ROOT = INSPECT.parents[1]
PUBLISHED = ROOT / "experiments" / "private-storage" / publication.VERSION
PASSED = "Scheduled {0}, passed {0}, failed 0, unscored 0\nRegraded {0} archives, 0 differences\nChecksums and published totals verified\n"


def load(path):
    return json.loads(path.read_text("utf-8"))


def save(path, value):
    path.write_text(json.dumps(value), "utf-8")


def edit(path, change):
    value = load(path)
    change(value)
    save(path, value)


def write_sums(folder):
    names = sorted(path.relative_to(folder).as_posix() for path in folder.rglob("*")
                   if path.is_file() and path.name != publication.SUMS)
    (folder / publication.SUMS).write_bytes("".join(
        f"{hashlib.sha256((folder / name).read_bytes()).hexdigest()}  {name}\n" for name in names).encode("ascii"))


def remake(folder):
    """What whoever changes a file can do as well: make the totals and the checksums match again."""
    run = folder / publication.RUN
    with contextlib.suppress(Exception):
        manifest = load(run / "manifest.json")
        found = results(run, manifest)
        derived = summary(manifest, found, len(found), 0)
        derived["runs"][0]["manifestSha256"] = manifest_sha256(run)
        save(folder / "results.json", derived)
        edit(folder / "usage.json", lambda usage: usage.update(totals=usage_totals(usage["rows"])))
    write_sums(folder)


def first_epoch(folder):
    """The published run cut down to one sample on each fixture, which keeps grading it quick."""
    shutil.copytree(PUBLISHED, folder)
    run = folder / publication.RUN
    edit(run / "manifest.json", lambda each: each.update(attempts=[one for one in each["attempts"] if one["epoch"] == 1]))
    digest = manifest_sha256(run)
    for path in [*run.glob("attempts/*"), *run.glob("evidence/*")]:
        if not path.name.split(".")[0].endswith("--1"):
            path.unlink()
        elif path.suffix == ".json":
            edit(path, lambda each: each.update(manifestSha256=digest))
    edit(folder / "usage.json", lambda usage: usage.update(rows=[row for row in usage["rows"] if row["attempt"].endswith("--1")]))
    remake(folder)


class FolderTest(unittest.TestCase):
    genuine_pin = publication.PINNED[publication.VERSION]

    @classmethod
    def setUpClass(cls):
        held = tempfile.TemporaryDirectory()
        cls.addClassCleanup(held.cleanup)
        cls.base = Path(held.name) / "public"
        reduced = mock.patch.object(publication, "EPOCHS", 1)
        reduced.start()
        cls.addClassCleanup(reduced.stop)
        first_epoch(cls.base)

    def setUp(self):
        held = tempfile.TemporaryDirectory()
        self.addCleanup(held.cleanup)
        self.tmp = Path(held.name)
        self.public = self.tmp / "public"
        self.restore()

    def restore(self):
        shutil.rmtree(self.public, ignore_errors=True)
        shutil.copytree(self.base, self.public)
        self.run_folder = self.public / publication.RUN
        self.pin()

    def pin(self):
        patch = mock.patch.dict(publication.PINNED, {publication.VERSION: hashlib.sha256((self.public / "SHA256SUMS").read_bytes()).hexdigest()})
        patch.start()
        self.addCleanup(patch.stop)

    def end(self, change, name="ledger--1"):
        edit(self.run_folder / "attempts" / f"{name}.end.json", change)

    def refused(self, why):
        with self.assertRaisesRegex(Exception, why):
            verify_publication(self.public)
        with contextlib.redirect_stderr(io.StringIO()), contextlib.redirect_stdout(io.StringIO()) as said:
            self.assertEqual(publication.main(["verify", str(self.public)]), 1)
        self.assertEqual(said.getvalue(), "")

    def test_any_change_fails_also_with_new_totals_and_checksums(self):
        run = lambda: self.run_folder
        manifest = lambda change: lambda: edit(run() / "manifest.json", change)
        row = lambda **values: lambda: edit(self.public / "usage.json", lambda each: each["rows"][0].update(values))

        def another_sample():
            shutil.copy(run() / "evidence" / "ledger--1.json.gz", run() / "evidence" / "claims--1.json.gz")
            theirs = load(run() / "attempts" / "ledger--1.end.json")
            self.end(lambda each: each.update(evidence=theirs["evidence"], reports=theirs["reports"], servedModels=[]), "claims--1")
            row(modelCalls=0)()

        def packed_again():
            path = run() / "evidence" / "claims--1.json.gz"
            packed = gzip.compress(gzip.decompress(path.read_bytes()), 1, mtime=0)
            path.write_bytes(packed)
            self.end(lambda each: each.update(evidence=hashlib.sha256(packed).hexdigest()), "claims--1")

        changes = {
            "another sample's archive, no served model, no calls": another_sample,
            "the same bytes packed again": packed_again,
            "the explanation": lambda: (self.public / "README.md").write_text("Another run.\n"),
            "a new text in the usage file": lambda: edit(self.public / "usage.json", lambda each: each.update(note="x")),
            "a token count": row(totalTokens=12, inputTokens=2),
            "a time in a usage row": row(elapsedSeconds=1.5),
            "a text in a usage row": row(agentId="Agent B"),
            "the manifest's limits": manifest(lambda each: each["limits"].update(turns=61)),
            "a digest in the manifest": manifest(lambda each: each["frozen"].update(commit="d" * 40)),
            "a start time": lambda: edit(run() / "attempts" / "ledger--1.start.json", lambda each: each.update(startedAt="2026-01-01T00:00:00+00:00")),
            "a count": lambda: self.end(lambda each: each.update(modelRetries=1)),
            "a duration": lambda: self.end(lambda each: each.update(modelSeconds=1.0)),
            "a list": lambda: self.end(lambda each: each.update(servedModels=[])),
            "a text": lambda: self.end(lambda each: each["conditions"]["S1"].update(reason="other")),
            "a flag": lambda: self.end(lambda each: each["conditions"]["S1"].update(holds=1)),
            "a new field": lambda: self.end(lambda each: each.update(note="x")),
            "a removed sample": lambda: [path.unlink() for path in run().glob("*/ledger--1.*")],
            "an added file": lambda: save(run() / "reviews.json", {}),
        }
        for what, change in changes.items():
            with self.subTest(what):
                self.restore()
                self.pin = lambda: None
                change()
                remake(self.public)
                self.refused("not the one published")
                del self.pin

    def test_matching_changed_durations_fail_authentication(self):
        self.public = self.tmp / "complete"
        shutil.copytree(PUBLISHED, self.public)
        self.run_folder = self.public / publication.RUN
        self.end(lambda each: each.update(modelSeconds=900.0))

        def update(usage):
            row = next(row for row in usage["rows"] if row["attempt"] == "ledger--1")
            row["modelSeconds"] = 900.0
            usage["totals"] = usage_totals(usage["rows"])

        edit(self.public / "usage.json", update)
        write_sums(self.public)
        with mock.patch.dict(publication.PINNED, {publication.VERSION: self.genuine_pin}):
            self.refused("not the one published")

    def test_filesystem_errors_hide_local_details(self):
        with mock.patch.object(publication, "read_folder", side_effect=OSError("confidential-location")), \
                contextlib.redirect_stderr(io.StringIO()) as said:
            self.assertEqual(publication.main(["verify", str(self.public)]), 1)
        self.assertNotIn("confidential-location", said.getvalue())

    def test_incomplete_enumeration_is_refused_before_grading(self):
        extra = self.public / "confidential-directory"
        scandir = os.scandir

        for directory, diagnostic in ((self.run_folder / "evidence", "could not read the publication folder or its files"),
                                      (extra, "does not match the files")):
            with self.subTest(directory=directory.name):
                if directory == extra:
                    extra.mkdir()
                    (extra / "confidential-file").touch()

                def scan(path):
                    if Path(path) == directory:
                        raise PermissionError(f"confidential-location {directory}")
                    return scandir(path)

                with mock.patch.object(os, "scandir", side_effect=scan) as scanned, \
                        mock.patch.object(publication, "check_run", wraps=publication.check_run) as graded, \
                        contextlib.redirect_stdout(io.StringIO()) as output, \
                        contextlib.redirect_stderr(io.StringIO()) as said:
                    status = publication.main(["verify", str(self.public)])
                self.assertEqual(status, 1)
                graded.assert_not_called()
                self.assertEqual(output.getvalue(), "")
                self.assertIn(diagnostic, said.getvalue())
                self.assertNotIn("confidential", said.getvalue())
                self.assertNotIn(str(self.public), said.getvalue())
                if directory == extra:
                    self.assertNotIn(mock.call(extra), scanned.call_args_list)
                else:
                    scanned.assert_any_call(directory)
        shutil.rmtree(extra)
        self.assertEqual(verify_publication(self.public)["totals"]["passed"], 8)

    def test_a_change_without_new_checksums_fails(self):
        for change in (lambda: (self.public / "README.md").write_text("x"), lambda: (self.run_folder / "manifest.json").unlink(),
                       lambda: save(self.public / "more.json", {})):
            self.restore()
            change()
            self.refused("does not match the files")

    def test_the_checked_bytes_are_graded_and_not_the_files_of_a_later_moment(self):
        read = publication.read_folder

        def read_and_then_change(root):
            files = read(root)
            self.end(lambda each: each["conditions"]["S1"].update(reason="changed"))
            (self.run_folder / "evidence" / "claims--1.json.gz").write_bytes(b"changed")
            (self.run_folder / "manifest.json").write_bytes(b"changed")
            return files

        with mock.patch.object(publication, "read_folder", read_and_then_change):
            self.assertEqual(verify_publication(self.public)["totals"]["passed"], 8)

    def test_a_broken_archive_is_refused_before_it_is_unpacked(self):
        path = self.run_folder / "evidence" / "ledger--1.json.gz"
        for packed in (path.read_bytes()[:-2], gzip.compress(b" " * (2 * 1024 * 1024))):
            path.write_bytes(packed)
            self.pin = lambda: None
            remake(self.public)
            with mock.patch("gzip.decompress", side_effect=AssertionError("unpacked")):
                self.refused("not the one published")

    def test_nothing_is_read_before_the_checksum_list_is_the_published_one(self):
        path = self.public / publication.SUMS
        path.write_bytes(path.read_bytes() + b"\n")
        with mock.patch("builtins.open", wraps=open) as opened:
            with self.assertRaisesRegex(PublicationError, "not the one published"):
                publication.read_folder(self.public)
        self.assertEqual([Path(call.args[0]).name for call in opened.call_args_list], [publication.SUMS])

    def test_links_special_files_and_large_files_are_refused(self):
        target = self.public / "README.md"
        makes = [(lambda: target.write_bytes(b" " * (publication.MOST_BYTES + 1)), "larger than the limit")]
        if os.name != "nt":
            makes += [(lambda: target.symlink_to(PUBLISHED / "README.md"), "link or a special"),
                      (lambda: os.mkfifo(target), "link or a special")]
        for make, why in makes:
            target.unlink()
            make()
            self.refused(why)

    def test_unexpected_names_stay_private_and_failure_releases_handles(self):
        name = self.public / ("confidential-entry" + ("\n" if os.name != "nt" else ""))
        name.touch()
        for _ in range(3):
            with contextlib.redirect_stderr(io.StringIO()) as said:
                self.assertEqual(publication.main(["verify", str(self.public)]), 1)
            self.assertIn("does not match the files", said.getvalue())
            self.assertNotIn("confidential-entry", said.getvalue())
        name.unlink()
        moved = self.tmp / "moved"
        self.public.rename(moved)
        self.assertEqual(verify_publication(moved)["totals"]["passed"], 8)


class SemanticTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with mock.patch("tempfile.TemporaryDirectory", side_effect=AssertionError("temporary directory")):
            cls.captured, cls.digests = publication.read_folder(PUBLISHED)

    manifest_path = f"{publication.RUN}/manifest.json"

    def setUp(self):
        self.files, self.hashes = self.captured.copy(), self.digests.copy()

    def edit(self, path, change):
        value = json.loads(self.files[path])
        change(value)
        self.files[path] = json.dumps(value).encode()
        self.hashes[path] = hashlib.sha256(self.files[path]).hexdigest()

    def end(self, change, name="ledger--1"):
        self.edit(f"{publication.RUN}/attempts/{name}.end.json", change)

    def manifest(self, change):
        self.edit(self.manifest_path, change)
        digest = self.hashes[self.manifest_path]
        for path in self.files:
            if path.startswith(f"{publication.RUN}/attempts/"):
                self.edit(path, lambda each: each.update(manifestSha256=digest))
        self.edit("results.json", lambda each: each["runs"][0].update(manifestSha256=digest))

    def usage(self, change):
        def update(usage):
            change(usage["rows"])
            usage["totals"] = usage_totals(usage["rows"])
        self.edit("usage.json", update)

    def check_run(self):
        return publication.check_run(self.files, self.hashes)

    def test_usage_requires_correspondence(self):
        changes = (
            lambda rows: rows.__setitem__(1, rows[0]),
            lambda rows: rows[0].update(modelSeconds=0),
            lambda rows: rows[0].update(reasoningTokens=rows[0]["outputTokens"] + 1),
            lambda rows: rows[0].update(totalTokens=rows[0]["totalTokens"] + 1),
        )
        for change in changes:
            with self.subTest(change=change):
                self.setUp()
                self.usage(change)
                with self.assertRaisesRegex(PublicationError, "usage"):
                    self.check_run()

    def test_schedule_is_checked_independently(self):
        self.manifest(lambda each: each["attempts"][0].update(epoch=7))
        with self.assertRaisesRegex(PublicationError, "schedule"):
            self.check_run()

    def test_a_manifest_that_names_another_contract_is_refused(self):
        self.manifest(lambda each: each.update(contract="private-storage-repair-2"))
        with self.assertRaisesRegex(Exception, "contradicts itself"):
            self.check_run()
        # Also when every record has the condition that the other contract adds.
        for path in self.files:
            if path.endswith(".end.json"):
                self.edit(path, lambda each: each["conditions"].update(A1={"holds": True, "reason": ""}))
        with self.assertRaisesRegex(PublicationError, "contract of the evidence does not match"):
            self.check_run()

    def test_equal_json_numbers_agree(self):
        self.end(lambda record: record["reports"].update(faultHits=1.0))
        self.assertEqual(self.check_run()["totals"]["passed"], 48)

    def test_records_that_grading_does_not_give_fail(self):
        for change in (lambda each: each["reports"].update(faultHits=True),
                       lambda each: each.update(failedHandlers=1),
                       lambda each: each["conditions"]["S1"].update(reason="other")):
            with self.subTest(change=change):
                self.setUp()
                self.end(change)
                with self.assertRaisesRegex(PublicationError, "grading the archives again differs"):
                    self.check_run()

    def test_a_changed_grader_prints_what_to_do_before_the_differences(self):
        judge = private_storage_runs.judge
        reason = "private reason " * 50

        def stricter(*args):
            found = judge(*args)
            found.conditions["S1"] = Finding(False, reason)
            return found

        with mock.patch.object(publication, "read_folder", return_value=(self.files, self.hashes)), \
                mock.patch.object(private_storage_runs, "judge", stricter), contextlib.redirect_stderr(io.StringIO()) as said:
            self.assertEqual(publication.main(["verify", str(PUBLISHED)]), 1)
        message = said.getvalue()
        self.assertIn("Review the changed verdicts and record an explicit compatibility decision.", message)
        self.assertNotIn("private reason", message)
        self.assertTrue(message.endswith(
            "First differences: ledger--1: conditions, ledger--1: outcome, payroll--1: conditions\n"))
        self.assertLess(len(message), 1500)

    def test_archive_record_digest_is_checked_before_unpacking(self):
        path = f"{publication.RUN}/evidence/ledger--1.json.gz"
        self.files[path] = b"changed"
        self.hashes[path] = hashlib.sha256(self.files[path]).hexdigest()
        decompress = gzip.decompress

        def unpack(packed):
            self.assertNotEqual(packed, b"changed")
            return decompress(packed)

        with mock.patch.object(gzip, "decompress", unpack):
            with self.assertRaisesRegex(PublicationError, "ledger--1: the archive is missing or is not the one that was graded"):
                self.check_run()

    def test_a_missing_or_contradictory_record_fails_with_a_new_inventory(self):
        self.end(lambda each: each.update(cause="recorded failure"))
        with self.assertRaisesRegex(PublicationError, "ledger--1: invalid passing outcome metadata"):
            self.check_run()
        del self.files[f"{publication.RUN}/attempts/ledger--1.end.json"]
        with self.assertRaisesRegex(PublicationError, "ledger--1: missing scheduled evidence"):
            self.check_run()

    def test_totals_are_computed_and_not_believed(self):
        for name, key, value, why in (("results.json", "passed", 47, "results.json differs"),
                                      ("usage.json", "totalTokens", 1, "totals in usage.json")):
            with self.subTest(why):
                self.setUp()
                self.edit(name, lambda each: each["totals"].update({key: value}))
                with self.assertRaisesRegex(PublicationError, why):
                    self.check_run()

    def test_manifest_attempt_cannot_supply_end_fields(self):
        mutations = dict(modelSeconds=900, reports={}, conditions={}, images={}, evidence="wrong",
                         outcome="failed", servedModels=[])
        for field, replacement in mutations.items():
            with self.subTest(field=field):
                self.setUp()
                original = json.loads(self.files[f"{publication.RUN}/attempts/ledger--1.end.json"])[field]
                if field not in ("outcome", "conditions"):
                    self.end(lambda each: each.update({field: replacement}))
                self.manifest(lambda each: each["attempts"][0].update({field: original}))
                with self.assertRaisesRegex(PublicationError, "attempt fields"):
                    self.check_run()

    def test_start_and_end_cannot_supply_fields_from_another_source(self):
        for field, value in (("fixture", "claims"), ("epoch", 2), ("name", "ledger--2"), ("startedAt", "unused")):
            with self.subTest(field=field):
                self.setUp()
                self.end(lambda each: each.update({field: value}))
                with self.assertRaisesRegex(PublicationError, "end record fields"):
                    self.check_run()
        for field, value in (("outcome", "passed"), ("attempt", "ledger--1")):
            with self.subTest(field=field):
                self.setUp()
                self.edit(f"{publication.RUN}/attempts/ledger--1.start.json", lambda each: each.update({field: value}))
                with self.assertRaisesRegex(PublicationError, "start record fields"):
                    self.check_run()

    def test_run_must_be_an_unpaired_model_run(self):
        for fields in (dict(kind="controls"), dict(paired=True), dict(paired=0), dict(paired=None)):
            with self.subTest(fields=fields):
                self.setUp()
                self.manifest(lambda each: each.update(fields))
                with self.assertRaisesRegex(PublicationError, "unpaired model run"):
                    self.check_run()
        self.setUp()
        self.manifest(lambda each: each.update(paired=False))
        self.assertEqual(self.check_run()["totals"]["passed"], 48)

    def test_every_sample_served_the_requested_configuration(self):
        for models in ([], ["Configuration 2"], ["Configuration 1", "Configuration 2"]):
            with self.subTest(models=models):
                self.end(lambda each: each.update(servedModels=models))
                with self.assertRaisesRegex(PublicationError, "served configuration"):
                    self.check_run()

    def test_duplicate_chain_is_refused_even_when_recompressed(self):
        run = publication.RUN
        source = json.loads(self.files[f"{run}/attempts/ledger--1.end.json"])
        archive = self.files[f"{run}/evidence/ledger--1.json.gz"]
        usage = json.loads(self.files["usage.json"])["rows"]
        row = next(row for row in usage if row["attempt"] == "ledger--1")
        for packed in (archive, gzip.compress(gzip.decompress(archive), 1, mtime=0)):
            with self.subTest(recompressed=packed != archive):
                self.setUp()
                path = f"{run}/evidence/ledger--2.json.gz"
                self.files[path] = packed
                self.hashes[path] = hashlib.sha256(packed).hexdigest()
                self.end(lambda each: each.update(source, attempt="ledger--2", evidence=self.hashes[path]), "ledger--2")
                self.edit(f"{run}/attempts/ledger--2.start.json", lambda each: each.update(startedAt=row["startedAt"]))
                self.usage(lambda rows: next(item for item in rows if item["attempt"] == "ledger--2").update(row, attempt="ledger--2"))
                with self.assertRaisesRegex(PublicationError, "duplicate evidence chain"):
                    self.check_run()

    def test_replay_requires_a_valid_chain_identity(self):
        grade = private_storage_runs._grade_again

        async def no_chain(*args):
            graded = await grade(*args)
            del graded["chainId"]
            return graded

        with mock.patch.object(private_storage_runs, "_grade_again", no_chain):
            with self.assertRaisesRegex(PublicationError, "invalid evidence chain"):
                self.check_run()

    def test_attempt_requires_digest_values(self):
        for key in ("promptSha256", "templateSha256"):
            with self.subTest(key=key):
                self.setUp()
                self.manifest(lambda each: each["attempts"][0].update({key: "invalid"}))
                with self.assertRaisesRegex(PublicationError, "attempt fields"):
                    self.check_run()

    def test_swapped_archives_must_fit_attempt_intervals(self):
        names = ("ledger--1", "ledger--2")
        archives = [f"{publication.RUN}/evidence/{name}.json.gz" for name in names]
        records = [json.loads(self.files[f"{publication.RUN}/attempts/{name}.end.json"]) for name in names]
        for index, path in enumerate(archives):
            self.files[path] = self.captured[archives[1 - index]]
            self.hashes[path] = self.digests[archives[1 - index]]
            other = records[1 - index]
            self.end(lambda each: each.update({key: other[key] for key in
                     ("evidence", "conditions", "reports", "failures", "failedHandlers")}), names[index])
        with self.assertRaisesRegex(PublicationError, r"ledger--1:.*attempt interval"):
            self.check_run()

    def ledger_bounds(self, started, ended):
        name = "ledger--1"
        self.edit(f"{publication.RUN}/attempts/{name}.start.json", lambda each: each.update(startedAt=started))
        self.end(lambda each: each.update(endedAt=ended))
        elapsed = (datetime.fromisoformat(ended) - datetime.fromisoformat(started)).total_seconds()
        self.usage(lambda rows: next(row for row in rows if row["attempt"] == name).update(
            startedAt=started, endedAt=ended, elapsedSeconds=round(elapsed, 3)))

    def ledger_archive(self, change):
        path = f"{publication.RUN}/evidence/ledger--1.json.gz"
        archive = json.loads(gzip.decompress(self.captured[path]))
        change(archive)
        packed = gzip.compress(json.dumps(archive).encode())
        self.files[path], self.hashes[path] = packed, hashlib.sha256(packed).hexdigest()
        self.end(lambda each: each.update(evidence=self.hashes[path]))

    def test_archive_times_must_fit_attempt_interval(self):
        path = f"{publication.RUN}/evidence/ledger--1.json.gz"
        receipt = json.loads(gzip.decompress(self.captured[path]))["receipt"]
        begun, sealed = (datetime.fromisoformat(receipt[key]) for key in ("startedAt", "sealed"))
        for start, end in ((begun + timedelta(milliseconds=1), sealed),
                           (begun, sealed - timedelta(milliseconds=1))):
            with self.subTest(start=start, end=end):
                self.setUp()
                self.ledger_bounds(start.isoformat(), end.isoformat())
                with self.assertRaisesRegex(PublicationError, "^ledger--1: evidence timestamps do not fit"):
                    self.check_run()
        offset = timezone(timedelta(hours=4))
        self.ledger_bounds(begun.astimezone(offset).isoformat(), sealed.astimezone(offset).isoformat())
        self.assertEqual(self.check_run()["totals"]["passed"], 48)

    def test_invalid_receipt_seal_times(self):
        path = f"{publication.RUN}/evidence/ledger--1.json.gz"
        receipt = json.loads(gzip.decompress(self.captured[path]))["receipt"]
        row = next(row for row in json.loads(self.files["usage.json"])["rows"] if row["attempt"] == "ledger--1")
        for sealed in (None, "invalid", receipt["sealed"].removesuffix("Z"),
                       (datetime.fromisoformat(row["startedAt"]) - timedelta(seconds=1)).isoformat()):
            with self.subTest(sealed=sealed):
                self.setUp()
                def change(archive):
                    if sealed is None:
                        del archive["receipt"]["sealed"]
                    else:
                        archive["receipt"]["sealed"] = sealed

                self.ledger_archive(change)
                with self.assertRaisesRegex(PublicationError, "^ledger--1: evidence timestamps do not fit"):
                    self.check_run()

        for value in (None, "invalid"):
            with self.subTest(started=value):
                self.setUp()
                self.ledger_archive(lambda archive: archive["receipt"].update(startedAt=value))
                with self.assertRaisesRegex(PublicationError, "^ledger--1: evidence timestamps do not fit"):
                    self.check_run()

    def test_receipt_must_agree_with_verified_seal(self):
        path = f"{publication.RUN}/evidence/ledger--1.json.gz"
        receipt = json.loads(gzip.decompress(self.captured[path]))["receipt"]
        sealed = datetime.fromisoformat(receipt["sealed"])
        for field, value in (
            ("sealed", (sealed - timedelta(milliseconds=1)).isoformat()),
            ("sealed", (sealed + timedelta(milliseconds=1)).isoformat()),
            ("sealed", sealed.astimezone(timezone(timedelta(hours=4))).isoformat()),
            ("drained", not receipt["drained"]), ("drained", 1),
            ("cut", receipt["cut"] + 1), ("cut", False),
            ("refused", receipt["refused"] + 1), ("refused", False),
            ("profile", "confidential-location"), ("unfinished", 1), ("unrecordedWrites", 1),
        ):
            with self.subTest(field=field, value=value):
                self.setUp()
                self.ledger_archive(lambda archive: archive["receipt"].update({field: value}))
                if field in ("cut", "refused") and type(value) is int:
                    self.end(lambda record: record["reports"].update({field: value}))
                why = ("the last entry is not the seal the receipt describes"
                       if type(value) is type(receipt.get(field, value)) else "invalid evidence chain")
                with self.assertRaisesRegex(PublicationError, f"^ledger--1: {why}$") as caught:
                    self.check_run()
                self.assertNotIn("compatibility decision", str(caught.exception))
                self.assertNotIn("confidential-location", str(caught.exception))

    def test_passing_outcome_metadata(self):
        for key, value in (("failedDuringCall", True), ("failedDuringCall", 0), ("reasons", ["other"]),
                           ("failures", ["other"]), ("cause", False), ("reasons", ""), ("failures", {}),
                           *(("death", value) for value in ({"exitCode": 137}, {}, False, 0, "", []))):
            with self.subTest(key=key, value=value):
                self.setUp()
                self.end(lambda each: each.update({key: value}))
                with self.assertRaisesRegex(PublicationError, r"^ledger--1: invalid passing outcome metadata"):
                    self.check_run()

        self.setUp()
        record = json.loads(self.files[f"{publication.RUN}/attempts/ledger--1.end.json"])
        ended = private_storage_runs.end_record({
            "error": {"message": "a recorded error"}, "limit": {"type": "time"},
            "scores": {private_storage_runs.SCORER: {"value": "C", "metadata": record}},
        }, True)
        self.assertEqual((ended["outcome"], ended["death"], ended["limit"], ended["error"]),
                         ("passed", None, "time", "a recorded error"))
        self.end(lambda record: record.update({key: ended[key] for key in ("death", "limit", "error")}))
        self.assertEqual(self.check_run()["totals"]["passed"], 48)

    def test_usage_counts_calls_and_accepts_recorded_event_time(self):
        usage = json.loads(self.files["usage.json"])
        manifest = json.loads(self.files[self.manifest_path])
        found = publication.published_records(manifest, self.files, self.hashes[self.manifest_path])
        row = next(row for row in usage["rows"] if row["attempt"] == "ledger--1")
        record = next(each for each in found if each["name"] == row["attempt"])
        start = datetime.fromisoformat(row["startedAt"])
        success = {"event": "model", "timestamp": (start + timedelta(seconds=5)).isoformat(),
                   "completed": (start + timedelta(seconds=65)).isoformat(),
                   "output": {"model": manifest["model"]}}
        failed = dict(success, timestamp=start.isoformat(),
                      completed=(start + timedelta(seconds=60)).isoformat(), output=None, error="failed")
        for events, seconds, retries in (([success], 60, 0), ([failed, success], 120, 0),
                                         ([failed, dict(success, retries=1)], 120, 1)):
            with self.subTest(seconds=seconds, retries=retries):
                ended = private_storage_runs.end_record({
                    "events": events, "scores": {private_storage_runs.SCORER: {"value": "C", "metadata": record}}
                }, True)
                self.assertEqual((ended["outcome"], ended["modelSeconds"], ended["modelRetries"]),
                                 ("passed", seconds, retries))
                timing = {key: ended[key] for key in ("modelSeconds", "modelRetries")}
                record.update(timing)
                row.update(timing, modelCalls=sum(bool(event.get("output")) for event in events))
                usage["totals"] = usage_totals(usage["rows"])
                publication.check_usage(usage, manifest, found)

        original = row.copy()
        for calls, seconds, tokens, why in ((0, 36, True, "count"), (0, 0, True, "count"),
                                            (0, 1, False, "count"), (0, 0, False, "count"),
                                            (1, -1, True, "timing"), (1, 1.01, True, "timing"),
                                            (1, float("inf"), True, "timing"), (1, float("nan"), True, "usage row")):
            with self.subTest(calls=calls, seconds=seconds, tokens=tokens):
                row.update(original, modelCalls=calls, modelSeconds=seconds)
                if not tokens:
                    row.update(dict.fromkeys(publication.TOKENS, 0))
                record.update(modelSeconds=seconds)
                usage["totals"] = usage_totals(usage["rows"])
                with self.assertRaisesRegex(PublicationError, why):
                    publication.check_usage(usage, manifest, found)


class PublishedTest(unittest.TestCase):
    def test_the_readme_states_the_limit_of_the_record(self):
        readme = (PUBLISHED / "README.md").read_text("utf-8")
        self.assertIn("Readers cannot check how we made this record from the private originals.", readme)

    def test_the_published_run_grades_again_without_writes_or_sockets(self):
        denied = AssertionError("offline")
        parse, unpack = json.loads, gzip.decompress
        counts = {}

        def observe(data, *args, **kwargs):
            parsed = parse(data, *args, **kwargs)
            if isinstance(parsed, dict) and "manifestSha256" in parsed:
                counts[data] = counts.get(data, 0) + 1
            return parsed

        with mock.patch("tempfile.TemporaryDirectory", side_effect=denied), \
                mock.patch.object(Path, "write_bytes", side_effect=denied), \
                mock.patch.object(Path, "write_text", side_effect=denied), \
                mock.patch("asyncio.new_event_loop", side_effect=denied), \
                mock.patch.object(socket, "socket", side_effect=denied), \
                mock.patch.object(socket, "socketpair", side_effect=denied), \
                mock.patch.object(socket, "create_connection", side_effect=denied), \
                mock.patch.object(json, "loads", observe), \
                mock.patch.object(gzip, "decompress", wraps=unpack) as decompress, \
                mock.patch.object(private_storage_runs, "results", side_effect=denied), \
                contextlib.redirect_stdout(io.StringIO()) as said:
            self.assertEqual(publication.main(["verify", str(PUBLISHED)]), 0)
        self.assertEqual(said.getvalue(), PASSED.format(48))
        self.assertEqual(len(counts), 96)
        self.assertTrue(all(count == 1 for count in counts.values()))
        self.assertEqual(decompress.call_count, 48)

    def test_the_verifier_runs_without_the_modules_of_unix(self):
        code = ("import sys; sys.modules.update(dict.fromkeys(('fcntl', 'pwd', 'grp', 'resource', 'termios')))\n"
                "from globalstack_inspect.private_storage_publication import main\n"
                "sys.exit(main(['verify', sys.argv[1]]))")
        done = subprocess.run([sys.executable, "-B", "-S", "-c", code, str(PUBLISHED)], cwd=INSPECT, capture_output=True, text=True, timeout=60)
        self.assertEqual((done.returncode, done.stdout, done.stderr), (0, PASSED.format(48), ""))

    def test_git_does_not_convert_the_line_endings_of_the_published_files(self):
        self.assertIn("experiments/private-storage/** -text\n", (ROOT / ".gitattributes").read_text("utf-8"))

    def test_the_pages_say_what_the_published_files_say(self):
        page = (ROOT / "docs" / "evaluation" / "private-storage-results.md").read_text("utf-8")
        totals, used = load(PUBLISHED / "results.json")["totals"], load(PUBLISHED / "usage.json")["totals"]
        self.assertIn("| {scheduled} | {passed} | {failed} | {unscored} |".format(**totals), page)
        for label, value in (("Model calls", "modelCalls"), ("Input tokens outside the cache", "inputTokens"),
                             ("Tokens written to the cache", "cacheWriteTokens"), ("Tokens read from the cache", "cachedInputTokens"),
                             (f"Output tokens, of which {used['reasoningTokens']:,} for reasoning", "outputTokens"), ("All tokens", "totalTokens")):
            self.assertIn(f"| {label} | {used[value]:,} |", page)
        for label, value in (("First start to last end", "wallSeconds"), ("Sum of the sample times", "summedElapsedSeconds"),
                             ("Sum of the time in model calls", "summedModelSeconds")):
            self.assertIn(f"| {label} | {used[value] / 60:.1f} minutes |", page)
        guide = (ROOT / "docs" / "evaluation" / "inspect.md").read_text("utf-8")
        self.assertNotIn("No model was called", guide)
        self.assertIn("(private-storage-results.md)", guide)


if __name__ == "__main__":
    unittest.main()
