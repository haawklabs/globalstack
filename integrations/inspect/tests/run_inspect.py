"""Run the Inspect integration tests from integrations/inspect.

`--part 0/3` runs the first of three parts. Every test is in exactly one part.
"""

import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, os.getcwd())


def names(suite):
    for test in suite:
        if isinstance(test, unittest.TestSuite):
            yield from names(test)
        else:
            yield test.id()


class Claimed(unittest.TestSuite):
    """Yields each test that no other process has taken yet, so a slow test holds up nobody else."""

    _cleanup = False

    def __init__(self, tests, claims):
        super().__init__(tests)
        self.claims = claims

    def __iter__(self):
        for index, test in enumerate(self._tests):
            try:
                Path(self.claims, str(index)).touch(exist_ok=False)
            except FileExistsError:
                continue
            yield test


class TimedResult(unittest.TextTestResult):
    def startTestRun(self):
        self.durations = []

    def startTest(self, test):
        super().startTest(test)
        self.started = time.monotonic()

    def stopTest(self, test):
        self.durations.append((time.monotonic() - self.started, test.id()))
        super().stopTest(test)


def part_of(tests, part):
    index, count = map(int, part.split("/"))
    if not 0 <= index < count:
        raise ValueError(f"no such part: {part}")
    return sorted(tests)[index::count]


def main(part):
    loader = unittest.defaultTestLoader
    tests = list(names(loader.discover("tests", pattern="test_*_inspect.py")))
    if loader.errors or not tests or len(set(tests)) != len(tests):
        sys.exit("Inspect discovery failed or returned empty or duplicate tests\n" + "\n".join(loader.errors))

    found = len(tests)
    tests = part_of(tests, part)
    count = min(5, len(tests))
    print(f"Part {part}: {len(tests)} of {found} tests for {count} processes", flush=True)
    with tempfile.TemporaryDirectory() as root:
        workers = []
        claims = Path(root, "claims")
        claims.mkdir()
        for index in range(count):
            folder = Path(root, str(index))
            folder.mkdir()
            env = dict(os.environ, HOME=str(folder), TMPDIR=str(folder), GLOBALSTACK_TEST_WORKER=str(index))
            command = [sys.executable, "-B", __file__, str(claims), *tests]
            workers.append(subprocess.Popen(command, env=env))
        codes = [worker.wait() for worker in workers]
        timings = []
        for path in Path(root).glob("*/durations.json"):
            timings.extend(json.loads(path.read_text(encoding="utf-8")))
    for seconds, name in sorted(timings, reverse=True)[:10]:
        print(f"{seconds:.2f}s {name}")
    if any(codes) or sorted(name for _, name in timings) != sorted(tests):
        sys.exit(f"Ran {len(timings)} of {len(tests)} tests, worker exit codes {codes}")


if __name__ == "__main__":
    if len(sys.argv) == 1:
        main("0/1")
    elif sys.argv[1] == "--part":
        main(sys.argv[2])
    else:
        claims, *selected = sys.argv[1:]
        loader = unittest.defaultTestLoader
        suite = Claimed([test for name in selected for test in loader.loadTestsFromName(name)], claims)
        result = unittest.TextTestRunner(resultclass=TimedResult).run(suite)
        Path(os.environ["TMPDIR"], "durations.json").write_text(json.dumps(result.durations), encoding="utf-8")
        sys.exit(int(not result.wasSuccessful() or bool(result.skipped)))
