"""Files shared by the Inspect study runners."""

from __future__ import annotations

import hashlib
import json
import os
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Any

from .grader import GraderClient
from .report import ReportError


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _sha256(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


def manifest_sha256(folder: Path) -> str:
    return _sha256((folder / "manifest.json").read_text("utf-8"))


def _write_new(path: Path, value: Any) -> None:
    """Writes a file that must not exist yet, and has it on disk before it returns."""
    with open(path, "x", encoding="utf-8") as file:
        json.dump(value, file, indent=2)
        file.flush()
        os.fsync(file.fileno())


def attempt_name(attempt: dict[str, Any]) -> str:
    parts = [attempt["fixture"], str(attempt["epoch"])]
    if "control" in attempt:
        parts.insert(0, attempt["control"].replace(" ", "-"))
    if "policy" in attempt:
        parts.append(attempt["policy"])
    return "--".join(parts)


def read_manifest(folder: Path) -> dict[str, Any]:
    return json.loads((folder / "manifest.json").read_text("utf-8"))


@contextmanager
def runner(folder: Path):
    """Marks the run as having a runner. The mark goes with the process, however that ends."""
    import fcntl  # Unix only, and reading a run must work without it
    with open(folder / "manifest.json", encoding="utf-8") as held:
        try:
            fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ReportError("another runner is active on this run") from None
        yield


def _active(folder: Path) -> bool:
    try:
        import fcntl
    except ImportError:  # no runner can have started here
        return False
    with open(folder / "manifest.json", encoding="utf-8") as file:
        try:
            fcntl.flock(file, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
    return False


def _path(folder: Path, attempt: dict[str, Any], what: str) -> Path:
    return folder / "attempts" / f"{attempt_name(attempt)}.{what}.json"


def started(folder: Path, attempt: dict[str, Any]) -> bool:
    return _path(folder, attempt, "start").exists()


def _publish(path: Path, value: dict[str, Any]) -> None:
    """Make a record visible only after it is complete."""
    with NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, prefix=".record-") as part:
        json.dump(value, part, indent=2)
        part.flush()
        os.fsync(part.fileno())
        os.link(part.name, path)


def claim(folder: Path, attempt: dict[str, Any], *, digest: str | None = None, include_attempt: bool = False) -> bool:
    """Records that a sample starts. False when it was started before, by whomever."""
    record = {"startedAt": now(), "manifestSha256": digest or manifest_sha256(folder)}
    if include_attempt:
        record["attempt"] = attempt_name(attempt)
    try:
        _publish(_path(folder, attempt, "start"), record)
    except FileExistsError:
        return False
    return True


def finish(folder: Path, attempt: dict[str, Any], record: dict[str, Any], *, digest: str | None = None) -> None:
    """Records how a sample ended. The file appears whole or not at all."""
    _publish(_path(folder, attempt, "end"), {
        **record, "manifestSha256": digest or manifest_sha256(folder),
        "attempt": attempt_name(attempt), "endedAt": now(),
    })


def project_path(folder: Path, attempt: dict[str, Any]) -> Path:
    return folder / "attempts" / f"{attempt_name(attempt)}.project"


def evidence_path(folder: Path, attempt: dict[str, Any]) -> Path:
    return folder / "evidence" / f"{attempt_name(attempt)}.json.gz"


def check_start(begun, digest, name):
    if begun["manifestSha256"] != digest:
        raise ReportError(f"the manifest was changed after {name} started")


def archived_grader(evidence: dict[str, Any]) -> GraderClient:
    pages = iter(evidence["activity"])

    async def send(method: str, path: str, body: Any = None) -> tuple[int, Any]:
        route = path.split("?")[0]
        if route == "/grader/v1/seal":
            return 200, evidence["receipt"]
        if route == "/grader/v1/seal/resources":
            return 200, {"count": len(evidence["resources"]), "value": evidence["resources"]}
        return (200, next(pages)) if route == "/grader/v1/seal/activity" else (404, None)

    return GraderClient(send)


def replay_locally(grading):
    # The archive is a synchronous transport behind the grader's async interface.
    try:
        grading.send(None)
    except StopIteration as done:
        return done.value
    finally:
        grading.close()
    raise ReportError("archived grading unexpectedly suspended")
