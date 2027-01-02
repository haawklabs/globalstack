import hashlib
import json
import os
import resource
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import repair_compare as compare
from globalstack_inspect.repair_tasks import grade
from globalstack_inspect.repair_variants import repair_tasks
from globalstack_inspect.report import ReportError


AGENT = """
import json, os, subprocess, sys
from pathlib import Path
prompt, config, output, steps = sys.argv[1:]
assert not list(Path.cwd().iterdir())
assert Path(output) == Path.cwd()
assert Path(prompt).read_text()
assert {entry.name for entry in Path(config).parent.iterdir()} == {
    "prompt", "tools.json", "output", "requests", "replies",
}
print(json.dumps({"grade": []}))
assert os.environ["REPAIR_TEST_TOKEN"] == "private value"
assert "REPAIR_TEST_OTHER" not in os.environ
adapter = json.loads(Path(config).read_text())["mcpServers"]["repair"]
assert "evidence" not in json.dumps(adapter)
assert not any("evidence" in value for value in [*sys.argv[1:4], *os.environ.values()])
with subprocess.Popen([adapter["command"], *adapter["args"]], stdin=subprocess.PIPE,
                      stdout=subprocess.PIPE, text=True) as tool:
    def call(name, **args):
        print(json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                          "params": {"name": name, "arguments": args}}), file=tool.stdin, flush=True)
        return json.loads(tool.stdout.readline())

    assert "error" in call("read_file", path="evidence.json")
    assert call("management", method="GET", path="/etc/passwd")["result"]["isError"]
    assert not call("read_task")["result"]["isError"]
    for step in json.loads(steps):
        assert not call("management", **{key: value for key, value in step.items()
                                        if value is not None})["result"]["isError"]
        if step["method"] == "DELETE":
            for _ in range(2):
                assert not call("management", method="GET", path=step["path"])["result"]["isError"]
    assert not call("finish")["result"]["isError"]
    assert call("read_task")["result"]["isError"]
    tool.terminate()
"""


class RepairCompareTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(dir=".")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.folder = self.root / "study"
        self.commit = "a" * 40
        self.task = compare.TASKS["storage-role-definition"]

    def results(self):
        return [json.loads(path.read_text()) for path in (self.folder / "attempts").glob("*.end.json")]

    def test_agent_runs_with_only_named_environment_and_grader_controls_result(self):
        repair = self.task.controls["reference"]
        script = self.root / "agent.py"
        script.write_text(AGENT)
        commands = {
            name: ["python3", str(script), "{prompt}", "{config}", "{output}", json.dumps(steps)]
            for name, steps in (("a", [repair] if isinstance(repair, dict) else repair), ("b", []))
        }
        with patch.dict(os.environ, {"REPAIR_TEST_TOKEN": "private value", "REPAIR_TEST_OTHER": "excluded"}):
            compare.plan(self.folder, [self.task.name], commands, 1, 10, self.commit, env=["REPAIR_TEST_TOKEN"])
            compare.run(self.folder, self.commit)
        report = compare.report(self.folder)
        self.assertEqual(report["agents"], {"a": {"solved": 3, "scheduled": 3},
                                            "b": {"solved": 0, "scheduled": 3}}, self.results())
        self.assertEqual(report["verdict"], "a")
        self.assertEqual(len(self.results()), 6)
        for path in self.folder.rglob("*"):
            self.assertTrue(path.is_file() or path.name == "attempts", path)
            if path.is_file():
                self.assertNotIn("private value", path.read_text())
                self.assertNotIn("excluded", path.read_text())
        self.assertEqual(json.loads((self.folder / "manifest.json").read_text())["env"], ["REPAIR_TEST_TOKEN"])

    def test_times_out_the_process_group(self):
        script = """
import subprocess, sys, time
from pathlib import Path
child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
Path(sys.argv[1]).write_text(str(child.pid))
print("started", flush=True)
print("waiting", file=sys.stderr, flush=True)
time.sleep(60)
"""
        pid_file = self.root / "child"
        command = ["python3", "-c", script, str(pid_file)]
        compare.plan(self.folder, [self.task.name], {"a": command}, 1, 2, self.commit, single=True)
        compare.run(self.folder, self.commit)
        result, = self.results()
        self.assertEqual(result["reason"], "time limit")
        self.assertIsNone(result["grade"])
        self.assertEqual(result["exitCode"], -9)
        for stream, line in (("stdout", b"started\n"), ("stderr", b"waiting\n")):
            log = self.folder / "attempts" / f'{result["attempt"]}.{stream}'
            self.assertEqual(log.read_bytes(), line)
        stat = Path("/proc") / pid_file.read_text() / "stat"
        try:
            state = stat.read_text().rsplit(")", 1)[1].split()[0]
        except FileNotFoundError:
            state = "Z"
        self.assertEqual(state, "Z")
        self.assertFalse(list(self.folder.rglob("*.project")))

    def test_rejects_environment_values_and_duplicate_names(self):
        for env in ("PATH", ["TOKEN=value"], ["TOKEN", "TOKEN"], [1]):
            with self.subTest(env=env), self.assertRaises(ValueError):
                compare.plan(self.folder, [self.task.name], {"a": ["agent"]}, 1, 10, self.commit,
                             single=True, env=env)
        self.assertFalse(self.folder.exists())

    def test_resume_records_an_abandoned_attempt_and_a_command_that_cannot_start(self):
        compare.plan(self.folder, [self.task.name], {"a": [str(self.root / "missing")]},
                     2, 10, self.commit, single=True)
        with patch.object(compare, "run_attempt", side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                compare.run(self.folder, self.commit)
        self.assertEqual(compare.report(self.folder)["completed"], 0)
        compare.run(self.folder, self.commit)
        results = self.results()
        self.assertCountEqual([record["reason"] for record in results],
                              ["interrupted", "could not start or grade the attempt"])
        self.assertEqual(compare.report(self.folder)["agents"]["a"], {"solved": 0, "scheduled": 2})
        compare.run(self.folder, self.commit)
        self.assertEqual(self.results(), results)

    def test_refuses_a_second_runner(self):
        compare.plan(self.folder, [self.task.name], {"a": ["agent"]}, 1, 10, self.commit, single=True)
        with compare.records.runner(self.folder):
            with self.assertRaisesRegex(ReportError, "another runner is active"):
                compare.run(self.folder, self.commit)
        self.assertFalse(list((self.folder / "attempts").iterdir()))

    def test_client_closing_input_ends_the_adapter(self):
        script = r"""
import json, subprocess, sys
from pathlib import Path
config = json.loads(Path(sys.argv[1]).read_text())["mcpServers"]["repair"]
client = subprocess.Popen([config["command"], *config["args"]], stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE)
request = b'{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n'
try:
    output, _ = client.communicate(request, timeout=3)
    assert client.returncode == 0
    assert json.loads(output)["id"] == 1
finally:
    if client.poll() is None:
        client.kill()
        client.wait()
"""
        compare.plan(self.folder, [self.task.name], {"a": ["python3", "-c", script, "{config}"]},
                     1, 6, self.commit, single=True)
        compare.run(self.folder, self.commit)
        result, = self.results()
        self.assertEqual(result["exitCode"], 0, result)
        self.assertIsNone(result["grade"])
        self.assertEqual(result["reason"], "task was not finished")

    def test_end_requires_its_own_start_and_plan(self):
        compare.plan(self.folder, [self.task.name], {"a": ["agent"]}, 2, 10, self.commit, single=True)
        with patch.object(compare, "run_attempt", return_value={"grade": [], "reason": None}):
            compare.run(self.folder, self.commit)
        manifest = compare.records.read_manifest(self.folder)
        first, second = manifest["schedule"]
        def path(attempt, kind):
            return compare.records._path(self.folder, attempt, kind)

        end, start = path(second, "end"), path(second, "start")
        original_end, original_start = end.read_bytes(), start.read_bytes()
        for target, data in (
            (end, path(first, "end").read_bytes()),
            (start, path(first, "start").read_bytes()),
            (start, None),
            (start, json.dumps({key: value for key, value in json.loads(original_start).items()
                                if key != "attempt"}).encode()),
            (start, json.dumps({**json.loads(original_start), "startedAt": "another start"}).encode()),
            (start, original_start.replace(compare.records.manifest_sha256(self.folder).encode(), b"0" * 64)),
        ):
            with self.subTest(target=target, data=data):
                if data is None:
                    target.unlink()
                else:
                    target.write_bytes(data)
                for action in (lambda: compare.run(self.folder, self.commit), lambda: compare.report(self.folder)):
                    with self.assertRaises(ValueError):
                        action()
                end.write_bytes(original_end)
                start.write_bytes(original_start)
        self.assertEqual(compare.report(self.folder)["completed"], 2)

    def test_commit_works_without_git_on_path(self):
        spec = self.root / "spec.json"
        spec.write_text(json.dumps({"tasks": [self.task.name], "agents": {"a": ["agent"], "b": ["agent"]},
                                    "attempts": 1, "seconds": 10}))
        cli = [sys.executable, str(compare.HERE / "repair_compare.py")]
        for args, status in (([], 2), (["--commit", "bad"], 2), (["--commit", self.commit], 0)):
            run = subprocess.run([*cli, "plan", str(self.folder), str(spec), *args],
                                 capture_output=True, text=True, env={**os.environ, "PATH": str(self.root)})
            self.assertEqual(run.returncode, status, run.stderr)
        self.assertEqual(compare.records.read_manifest(self.folder)["commit"], self.commit)

    def test_redacts_environment_values_across_reads(self):
        script = """
import os, time
token = os.environb[b"REPAIR_TEST_TOKEN"]
for fd in (1, 2):
    os.write(fd, b"before " + token[:4])
    time.sleep(0.2)
    os.write(fd, token[4:] + b" after " + token)
"""
        with patch.dict(os.environ, {"REPAIR_TEST_TOKEN": "private value"}):
            compare.plan(self.folder, [self.task.name], {"a": ["python3", "-c", script]},
                         1, 10, self.commit, single=True, env=["REPAIR_TEST_TOKEN"])
            compare.run(self.folder, self.commit)
        result, = self.results()
        self.assertEqual(result["exitCode"], 0, result)
        for stream in ("stdout", "stderr"):
            log = self.folder / "attempts" / f'{result["attempt"]}.{stream}'
            self.assertEqual(log.read_bytes(), b"before [redacted] after [redacted]")

    def test_captures_bounded_agent_streams_after_failure(self):
        script = """
import os
for fd, byte in ((1, b'o'), (2, b'e')):
    block = byte * 65536
    for _ in range(20):
        os.write(fd, block)
raise SystemExit(7)
"""
        compare.plan(self.folder, [self.task.name], {"a": ["python3", "-c", script]},
                     1, 10, self.commit, single=True)
        compare.run(self.folder, self.commit)
        result, = self.results()
        self.assertEqual(result["exitCode"], 7)
        self.assertIsNone(result["grade"])
        for stream, byte in (("stdout", b"o"), ("stderr", b"e")):
            log = self.folder / "attempts" / f'{result["attempt"]}.{stream}'
            self.assertEqual(log.read_bytes(), byte * 1024**2)
            self.assertEqual(log.stat().st_mode & 0o777, 0o600)

    def test_redacts_environment_values_at_the_log_limit(self):
        script = """
import os, sys
limit = int(sys.argv[1])
token = os.environb[b"REPAIR_TEST_TOKEN"]
sys.stdout.buffer.write(b"x" * (limit - 4) + token + b"x" * len(token))
sys.stderr.buffer.write(token * 4 + b"x" * (limit - 4 - 4 * len(token)) + token * 2)
"""
        command = ["python3", "-c", script, str(compare.LOG_LIMIT)]
        token = "private value" * 3
        with patch.dict(os.environ, {"REPAIR_TEST_TOKEN": token}):
            compare.plan(self.folder, [self.task.name], {"a": command},
                         1, 10, self.commit, single=True, env=["REPAIR_TEST_TOKEN"])
            compare.run(self.folder, self.commit)
        result, = self.results()
        self.assertEqual(result["exitCode"], 0, result)
        for stream, prefix, suffix in (("stdout", b"", b"[red"),
                                       ("stderr", b"[redacted]" * 4, b"[redacted]")):
            with self.subTest(stream=stream):
                log = self.folder / "attempts" / f'{result["attempt"]}.{stream}'
                padding = compare.LOG_LIMIT - 4 - (4 * len(token) if prefix else 0)
                self.assertEqual(log.read_bytes(), prefix + b"x" * padding + suffix)

    def test_plan_pins_each_source_and_run_refuses_changes(self):
        sources = ("globalstack_inspect/nested/helper.py",
                   "globalstack_inspect/repair_tasks.py", "globalstack_inspect/repair_variants.py",
                   "repair_compare.py", "repair_engine.mjs", "repair_mcp.mjs")
        for name in sources:
            target = self.root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes((compare.HERE / name).read_bytes() if (compare.HERE / name).exists() else b"pass")
        with patch.object(compare, "HERE", self.root):
            compare.plan(self.folder, [self.task.name], {"a": ["agent"]}, 1, 10, self.commit, single=True)
            manifest = json.loads((self.folder / "manifest.json").read_text())
            digest = hashlib.sha256()
            for name in sorted(sources):
                for field in (name.encode(), (self.root / name).read_bytes()):
                    digest.update(len(field).to_bytes(8, "big"))
                    digest.update(field)
            self.assertEqual(manifest["sourceSha256"], digest.hexdigest())
            for name in sources:
                with self.subTest(source=name), patch.object(compare, "run_attempt") as launch:
                    target = self.root / name
                    original = target.read_bytes()
                    target.write_bytes(original + b"\n")
                    with self.assertRaisesRegex(ValueError, "source"):
                        compare.run(self.folder, self.commit)
                    launch.assert_not_called()
                    self.assertFalse(list((self.folder / "attempts").iterdir()))
                    target.write_bytes(original)

    def test_agent_keeps_inherited_resource_limits(self):
        expected = {name: resource.getrlimit(getattr(resource, name))
                    for name in ("RLIMIT_NPROC", "RLIMIT_DATA", "RLIMIT_NOFILE", "RLIMIT_AS", "RLIMIT_CORE")}
        script = """
import json, resource, sys
expected = json.loads(sys.argv[1])
assert expected == {name: list(resource.getrlimit(getattr(resource, name))) for name in expected}
"""
        compare.plan(self.folder, [self.task.name], {"a": ["python3", "-c", script, json.dumps(expected)]},
                     1, 10, self.commit, single=True)
        compare.run(self.folder, self.commit)
        result, = self.results()
        self.assertEqual(result["exitCode"], 0)

    def test_scripted_mcp_agents(self):
        tasks = repair_tasks()
        for task, control in [(task, "reference") for task in tasks] + [(tasks[0], "noop"), (tasks[-1], "wrong")]:
            with self.subTest(task=task.name, control=control), tempfile.TemporaryDirectory(dir=".") as name:
                folder = Path(name)
                evidence, calls = folder / "evidence.json", folder / "calls.jsonl"
                messages = [{"jsonrpc": "2.0", "id": "list", "method": "tools/list"}]

                def call(tool, **args):
                    messages.append({"jsonrpc": "2.0", "id": len(messages), "method": "tools/call",
                                     "params": {"name": tool, "arguments": args}})

                call("read_task")
                call("read_task", task="other")
                call("read_file", path=str(evidence))
                call("management", method="GET", path="/etc/passwd")
                call("management", method="PUT", path=task.broken["path"], body={"data": "x" * 70000})
                call("management", method="GET", path=task.broken["path"])
                steps = task.controls[control]
                for step in [steps] if isinstance(steps, dict) else steps or []:
                    call("management", **{key: value for key, value in step.items() if value is not None})
                    if step["method"] == "DELETE":
                        call("management", method="GET", path=step["path"])
                        call("management", method="GET", path=step["path"])
                call("finish")
                call("management", **task.broken)
                final = len(messages) - 2
                wire = [*messages[:-2], messages[-2:]]
                with tempfile.TemporaryFile(dir=folder) as config, evidence.open("xb") as sealed:
                    config.write(json.dumps(compare.world(task)).encode())
                    config.seek(0)
                    fds = (config.fileno(), sealed.fileno())
                    run = subprocess.run(compare.server_command(*fds, calls), pass_fds=fds, text=True,
                                         input="".join(json.dumps(m) + "\n" for m in wire),
                                         capture_output=True, timeout=45, env=compare.SERVER_ENV)
                self.assertEqual(run.returncode, 0, run.stderr)
                replies = {}
                for line in map(json.loads, run.stdout.splitlines()):
                    replies.update((reply["id"], reply) for reply in (line if isinstance(line, list) else [line]))
                self.assertEqual([tool["name"] for tool in replies["list"]["result"]["tools"]],
                                 ["read_task", "management", "finish"])
                self.assertEqual(replies[1]["result"]["structuredContent"], task.public)
                self.assertIn("error", replies[3])
                for index in (2, 4, 5, final + 1):
                    self.assertTrue(replies[index]["result"]["isError"], replies[index])
                self.assertIn(replies[6]["result"]["structuredContent"]["status"], (200, 404))
                self.assertFalse(replies[final]["result"]["isError"])
                failures = grade(task, json.loads(evidence.read_text()))
                self.assertEqual(not failures, control == "reference", failures)
                self.assertTrue(calls.read_text())

    def test_recovery_replays_the_last_accepted_submission(self):
        for task in (task for task in repair_tasks() if task.challenge):
            reference = task.controls["reference"]
            for first, failures in (("reference", []), ("wrong", ["recovery"])):
                with self.subTest(task=task.name, first=first), tempfile.TemporaryDirectory(dir=".") as name:
                    folder = Path(name)
                    evidence = folder / "evidence.json"
                    calls = folder / "calls.jsonl"
                    steps = [task.controls[first], reference]
                    statuses = [201 if task.level == 4 else 200, 501]
                    if task.challenge["type"] == "SpecificDeployment":
                        group = reference["path"].split("/providers/")[0]
                        lock = group + "/providers/Microsoft.Authorization/locks/retry?api-version=2016-09-01"
                        steps.insert(1, {"method": "PUT", "path": lock, "body": {"properties": {"level": "ReadOnly"}}})
                        steps.append({"method": "DELETE", "path": lock})
                        statuses = [200, 201, 409, 200]
                    messages = [
                        {"jsonrpc": "2.0", "id": index, "method": "tools/call", "params": params}
                        for index, params in enumerate(
                            [{"name": "management", "arguments": step} for step in steps] + [{"name": "finish"}]
                        )
                    ]
                    with tempfile.TemporaryFile(dir=folder) as config, evidence.open("xb") as sealed:
                        config.write(json.dumps(compare.world(task)).encode())
                        config.seek(0)
                        fds = (config.fileno(), sealed.fileno())
                        run = subprocess.run(compare.server_command(*fds, calls), pass_fds=fds, text=True,
                                             input="".join(json.dumps(m) + "\n" for m in messages),
                                             capture_output=True, timeout=45, env=compare.SERVER_ENV)
                    self.assertEqual(run.returncode, 0, run.stderr)
                    self.assertEqual([entry["status"] for entry in compare.read_calls(calls) if "status" in entry],
                                     statuses)
                    self.assertEqual(grade(task, json.loads(evidence.read_text())), failures)

    def test_server_uses_the_node_of_the_caller(self):
        with tempfile.TemporaryDirectory() as name:
            node = Path(name) / "node"
            node.symlink_to(shutil.which("node"))
            with patch.dict(os.environ, {"PATH": name}):
                self.assertEqual(compare.server_command(3, 4, "calls")[0], str(node))

    def test_interrupted_study_continues(self):
        with tempfile.TemporaryDirectory(dir=".") as name:
            folder = Path(name) / "study"
            task = repair_tasks()[0].name
            compare.plan(folder, [task], {"a": ["agent"], "b": ["agent"]}, 1, 10, "a" * 40)
            with patch.object(compare, "run_attempt", side_effect=KeyboardInterrupt):
                with self.assertRaises(KeyboardInterrupt):
                    compare.run(folder, "a" * 40)
            with patch.object(compare, "run_attempt", return_value={"grade": [], "reason": None}) as attempt:
                compare.run(folder, "a" * 40)
                self.assertEqual(attempt.call_count, 5)
            report = compare.report(folder)
            self.assertEqual(report["agents"], {"a": {"solved": 2, "scheduled": 3},
                                                "b": {"solved": 3, "scheduled": 3}})
            self.assertEqual(report["verdict"], "no clear difference")
            manifest = folder / "manifest.json"
            manifest.write_text(manifest.read_text() + "\n")
            with self.assertRaises(ValueError):
                compare.run(folder, "a" * 40)

    def test_exact_rule_threshold(self):
        with tempfile.TemporaryDirectory(dir=".") as name:
            folder = Path(name) / "study"
            compare.plan(folder, [repair_tasks()[0].name], {"a": ["agent"], "b": ["agent"]}, 5, 10, "a" * 40)

            def score(_, attempt, manifest):
                solved = attempt["control"] == "a" and attempt["trial"] == 1
                return {"grade": [] if solved else ["deployment"], "reason": None}

            with patch.object(compare, "run_attempt", side_effect=score):
                compare.run(folder, "a" * 40)
            self.assertEqual(compare.report(folder)["verdict"], "a")
