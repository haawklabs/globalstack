"""Export and grade repository patches for the fixed repair tasks."""

import argparse
import json
import os
import re
import resource
import stat
import subprocess
import tempfile
from pathlib import Path

from globalstack_inspect.repair_tasks import grade
from globalstack_inspect.repair_variants import repair_tasks

HERE = Path(__file__).resolve().parent
SOURCE = HERE.parent.parent
LIMIT = 256 * 1024
DATE = "2026-09-02T00:00:00Z"
FILE = "deployment.json"
REPOSITORY_RULE = ("The deployment in deployment.json fails. "
                   "Return a patch of deployment.json that corrects it.")
ENV = {
    "PATH": os.environ.get("PATH", os.defpath), "LC_ALL": "C",
    "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_ATTR_NOSYSTEM": "1",
    "GIT_AUTHOR_NAME": "Repair tasks", "GIT_AUTHOR_EMAIL": "repair@example.invalid",
    "GIT_COMMITTER_NAME": "Repair tasks", "GIT_COMMITTER_EMAIL": "repair@example.invalid",
    "GIT_AUTHOR_DATE": DATE, "GIT_COMMITTER_DATE": DATE,
    "GLOBALSTACK_ENABLE_DOCKER_WORKLOADS": "0",
}
GIT = ("git", "-c", "core.hooksPath=/dev/null", "-c", "core.attributesFile=/dev/null")
ENGINE = f"""
import {{readFileSync}} from 'node:fs';
import {{openWorld, replay}} from {json.dumps((HERE / "repair_engine.mjs").as_uri())};
const {{write, ...input}} = JSON.parse(readFileSync(0, 'utf8'));
input.repository = true;
process.stdout.write(JSON.stringify(await (write ? replay(input, [write]) : openWorld(input))));
"""


def _limits():
    resource.setrlimit(resource.RLIMIT_AS, (4 << 30, 4 << 30))
    resource.setrlimit(resource.RLIMIT_FSIZE, (4 << 20, 4 << 20))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))


def _run(command, cwd, data=b""):
    with tempfile.TemporaryFile(dir=cwd) as output:
        result = subprocess.run(command, cwd=cwd, input=data, stdout=output, stderr=subprocess.DEVNULL,
                                env=ENV, timeout=20, preexec_fn=_limits)
        if result.returncode:
            raise ValueError("command failed or exceeded a resource limit")
        output.seek(0)
        return output.read()


def _git(repo, *args, data=b""):
    return _run((*GIT, *args), repo, data)


def _write_body(repo, body):
    (repo / FILE).write_bytes((json.dumps(body, indent=2) + "\n").encode())


def _engine(repo, inputs):
    evidence = _run(("node", "--max-old-space-size=256", "--disable-wasm-trap-handler",
                     "--experimental-permission", f"--allow-fs-read={HERE / 'repair_engine.mjs'}",
                     *(f"--allow-fs-read={path}" for path in (
                         SOURCE / "apps", SOURCE / "packages", SOURCE / "package.json",
                         SOURCE / "node_modules", (SOURCE / "node_modules").resolve())),
                     "--input-type=module", "-e", ENGINE), repo, json.dumps(inputs).encode())
    return json.loads(evidence)


def _environment(repo, task):
    return _engine(repo, dict(seed=task.seed, broken=task.broken, environmentOnly=True))


def _prepare(repo, task):
    repo.mkdir(mode=0o700)
    _git(repo, "init", "--template=", "--object-format=sha1", "--initial-branch=main")
    _write_body(repo, task.broken["body"])


def _base(repo, task):
    _prepare(repo, task)
    (repo / "environment.json").write_bytes((json.dumps(_environment(repo, task), indent=2) + "\n").encode())
    (repo / "README.md").write_bytes((
        f"# {task.name}\n\nDeploy to a prepared emulator with `ARM_ENDPOINT` and `ARM_TOKEN` set.\n\n"
        "`environment.json` shows existing resources and lists earlier deployments from oldest to newest.\n\n"
        "~~~sh\n"
        'curl --fail-with-body -X PUT -H "Authorization: Bearer $ARM_TOKEN" \\\n'
        '  -H "Content-Type: application/json" --data-binary @deployment.json \\\n'
        f'  "${{ARM_ENDPOINT}}{task.broken["path"]}"\n'
        "~~~\n"
    ).encode())
    _git(repo, "add", "--", FILE, "README.md", "environment.json")
    _git(repo, "commit", "--quiet", "--no-gpg-sign", "-m", "Add deployment")
    return _git(repo, "rev-parse", "HEAD").decode().strip()


def export(folder):
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (folder / "instances.jsonl").open("x", encoding="utf-8") as instances, \
            (folder / "problems.jsonl").open("x", encoding="utf-8") as problems:
        for task in repair_tasks(deployment_rule=REPOSITORY_RULE):
            repo = folder / task.name
            base = _base(repo, task)
            reference = task.controls["reference"]
            if isinstance(reference, list):
                continue
            public = dict(instance_id=task.name, repo=task.name, base_commit=base,
                          problem_statement=task.prompt, version="1")
            try:
                _write_body(repo, reference["body"])
                patch = _git(repo, "diff", "--no-ext-diff", "--no-textconv", "--", FILE).decode()
            finally:
                _write_body(repo, task.broken["body"])
            record = dict(public, patch=patch, test_patch="", created_at=DATE, FAIL_TO_PASS=["deployment"],
                          PASS_TO_PASS=[], difficulty=task.level)
            instances.write(json.dumps(record) + "\n")
            problems.write(json.dumps(public) + "\n")


def _apply(repo, patch):
    if b"\0" in patch or re.search(rb"(?m)^(GIT binary patch|Binary files )", patch):
        raise ValueError("binary patch")
    if re.search(rb"(?m)^(rename |copy |similarity index |dissimilarity index )", patch):
        raise ValueError("rename or copy")
    if re.search(rb"(?m)^(old mode |new mode |new file mode |deleted file mode |index .* (?!100644$)[0-9]{6}$)", patch):
        raise ValueError("file mode or link change")
    # diff -u adds a tab and a timestamp to the file names.
    headers = [re.sub(rb"^((?:---|\+\+\+) .*)\t[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?(?: [+-][0-9]{4})?$", rb"\1", header)
               for header in re.findall(rb"(?m)^(?:diff --git |--- |\+\+\+ ).*$", patch)]
    expected = [b"--- a/deployment.json", b"+++ b/deployment.json"]
    # Hunk text can resemble a header. Git must also report exactly one allowed path.
    if headers != expected and headers != [b"diff --git a/deployment.json b/deployment.json", *expected]:
        raise ValueError("unexpected patch path or header")
    if _git(repo, "apply", "--numstat", "-z", data=patch).split(b"\t", 2)[-1] != b"deployment.json\0":
        raise ValueError("unexpected patch path")
    try:
        _git(repo, "apply", "--cached", data=patch)
    except ValueError:
        raise ValueError("patch does not apply to the base") from None
    if not _git(repo, "ls-files", "--stage", "--", FILE).startswith(b"100644 "):
        raise ValueError("file mode or link change")
    return json.loads(_git(repo, "show", f":{FILE}"))


def _evaluate(task, patch):
    with tempfile.TemporaryDirectory(dir=Path.cwd()) as tmp:
        repo = Path(tmp) / "base"
        _prepare(repo, task)
        _git(repo, "add", "--", FILE)
        body = _apply(repo, patch)
        inputs = dict(seed=task.seed, broken=task.broken, probe=task.probe,
                      challenge=task.challenge and task.challenge["resource"], write={**task.broken, "body": body})
        return grade(task, _engine(repo, inputs))


def grade_predictions(folder, predictions):
    if not folder.is_dir():
        raise ValueError("export folder does not exist")
    tasks = {t.name: t for t in repair_tasks() if isinstance(t.controls["reference"], dict)}
    pending, errors = {}, {}
    with os.fdopen(os.open(predictions, os.O_RDONLY | os.O_NONBLOCK), "rb") as source:
        if not stat.S_ISREG(os.fstat(source.fileno()).st_mode):
            raise ValueError("predictions must be a regular file")
        for number in range(1, 65):
            line = source.readline(6 * LIMIT + 4097)
            if not line:
                break
            if len(line) > 6 * LIMIT + 4096:
                raise ValueError("prediction line exceeds size limit")
            try:
                row = json.loads(line)
                name = row["instance_id"]
                if not isinstance(name, str) or not re.fullmatch(r"[a-zA-Z0-9_.-]{1,128}", name):
                    raise ValueError
                if name in pending or name in errors:
                    errors[name] = "duplicate instance"
                elif name not in tasks:
                    errors[name] = "unknown instance"
                elif not isinstance(row.get("model_name_or_path"), str) or not isinstance(row.get("model_patch"), str):
                    errors[name] = "invalid prediction fields"
                else:
                    patch = row["model_patch"].encode()
                    if len(patch) > LIMIT:
                        errors[name] = "patch exceeds size limit"
                    else:
                        pending[name] = patch
            except (ValueError, KeyError, TypeError, RecursionError):
                errors[f"line {number}"] = "invalid prediction"
        else:
            if source.read(1):
                raise ValueError("too many predictions")
    report = {key: [] for key in ("submitted", "completed", "resolved", "unresolved", "empty patch")}
    report.update(submitted=sorted(pending.keys() | errors.keys()), error=errors)
    for name in sorted(pending.keys() - errors.keys()):
        patch = pending[name]
        if not patch.strip():
            report["empty patch"].append(name)
            continue
        try:
            failures = _evaluate(tasks[name], patch)
        except (subprocess.TimeoutExpired, OSError, RecursionError, TypeError, AttributeError, KeyError):
            errors[name] = "evaluation failed or exceeded a resource limit"
        except json.JSONDecodeError:
            errors[name] = "invalid deployment or evidence JSON"
        except ValueError as error:
            errors[name] = str(error)
        else:
            report["completed"].append(name)
            report["unresolved" if failures else "resolved"].append(name)
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("export").add_argument("folder", type=Path)
    grading = commands.add_parser("grade")
    for field in ("folder", "predictions", "report"):
        grading.add_argument(field, type=Path)
    args = parser.parse_args()
    try:
        if args.command == "export":
            export(args.folder)
        else:
            result = grade_predictions(args.folder, args.predictions)
            args.report.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    except (ValueError, OSError, subprocess.TimeoutExpired) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
