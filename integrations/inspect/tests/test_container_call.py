import asyncio
import base64
import gzip
import hashlib
import json
import os
import random
import shutil
import threading
import tracemalloc
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

from globalstack_inspect import container_call as calls
from globalstack_inspect.container_call import CHUNK_BYTES, GRADER_CALL, ContainerCallError, Unread, container_call
from globalstack_inspect.grader import GraderClient
from globalstack_inspect.outcomes import FAILED, INFRASTRUCTURE_FAILURE
from test_outcomes import EXPECT, GROUP, SEALED_RESOURCES, Emulator, grade

OUTPUT_LIMIT = 10 * 1024 * 1024


class Server:
    """Serves the answers of an `Emulator` over HTTP on loopback."""

    def __init__(self, emulator):
        class Handler(BaseHTTPRequestHandler):
            def answer(self):
                self.rfile.read(int(self.headers.get("content-length") or 0))
                status, body = asyncio.run(emulator.send(self.command, self.path))
                data = body if isinstance(body, bytes) else json.dumps(body, ensure_ascii=False).encode()
                self.send_response(status)
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                try:
                    self.wfile.write(data)
                except (BrokenPipeError, ConnectionResetError):
                    pass

            do_GET = do_POST = answer

            def log_message(self, *_):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, args=(0.02,), daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


@unittest.skipUnless(shutil.which("node"), "node is not installed")
class ContainerCallTest(unittest.IsolatedAsyncioTestCase):
    def serve(self, emulator, keep=OUTPUT_LIMIT):
        """A transport that runs the real script and, as Inspect does, keeps only the last `keep` bytes of its output."""
        server = Server(emulator)
        self.addCleanup(server.close)
        self.outputs = []

        async def run(arguments):
            process = await asyncio.create_subprocess_exec("node", "--input-type=module", "-e", GRADER_CALL, *arguments, stdout=-1,
                                                           env={"PATH": os.environ["PATH"], "GLOBALSTACK_GRADER_TOKEN": "x" * 40})
            output, _ = await process.communicate()
            self.assertEqual(process.returncode, 0)
            self.outputs.append(len(output))
            return output[-keep:].decode()

        async def send(method, path, body=None):
            return await container_call(run, method, path, str(server.port), "" if body is None else json.dumps(body))

        return send

    async def graded(self, emulator, expect=EXPECT):
        grader = Emulator()
        grader.send = self.serve(emulator)
        return await grade(grader, expect=expect)

    async def test_a_resource_larger_than_the_output_of_a_call_is_graded_as_over_direct_http(self):
        emulator = Emulator(({**GROUP, "tags": {"fill": '"' * 3_300_000}},))
        absent = {"resources": [{"type": GROUP["type"], "name": "other"}]}
        direct, carried = await grade(emulator, expect=absent), await self.graded(emulator, absent)
        self.assertEqual((carried.outcome, carried.reasons, carried), (FAILED, [], direct))

    async def test_an_answer_in_many_pieces_is_the_answer(self):
        noise = "".join(random.Random(1).choices("abcdefghijklmnopqrstuvwxyz0123456789+/ABCDEFGHIJKLMNOPQRSTUVWXYZ", k=150_000))
        emulator = Emulator(({**GROUP, "tags": {"fill": noise + "\u0001é😀" * 10_000}},))
        with mock.patch.object(calls, "CHUNK_BYTES", 100_000):
            self.assertEqual(await self.serve(emulator)("GET", SEALED_RESOURCES), emulator.answers[SEALED_RESOURCES])
        self.assertEqual(len(self.outputs), 3)
        # A piece takes at most a third more than its bytes, so one of CHUNK_BYTES fits in what Inspect keeps.
        self.assertLess(max(self.outputs), 100_000 * 4 / 3 + 300)
        self.assertLess(CHUNK_BYTES * 4 / 3 + 10_000, OUTPUT_LIMIT)

    async def test_an_answer_above_the_maximum_names_it(self):
        emulator = Emulator(({**GROUP, "tags": {"fill": "x" * 300_000}},))
        with mock.patch.object(calls, "MAX_ANSWER_BYTES", 256 * 1024):
            result = await self.graded(emulator)
        self.assertEqual(result.outcome, INFRASTRUCTURE_FAILURE)
        self.assertEqual(result.reasons, [f"resources: AnswerTooLarge: GET {SEALED_RESOURCES} answered more than 0.25 MiB, the most that is read through the container"])

    async def test_a_sandbox_that_keeps_less_output_is_named(self):
        noise = "".join(random.Random(2).choices("abcdefghijklmnop0123456789", k=300_000))
        with self.assertRaisesRegex(ContainerCallError, "The sandbox must keep 8"):
            await self.serve(Emulator(({**GROUP, "tags": {"fill": noise}},)), keep=100_000)("GET", SEALED_RESOURCES)

    async def test_pieces_of_different_answers_are_never_joined(self):
        self.enterContext(mock.patch.object(calls, "CHUNK_BYTES", 1000))
        emulator, size = Emulator(), 1010
        bodies = iter([b"a" * size, b"b" * size, b"c" * size, b"c" * size])

        async def changing():
            return 200, next(bodies)

        emulator.answers["/x"] = changing
        self.assertEqual(await self.serve(emulator)("GET", "/x"), (200, {"raw": "c" * size}))

        self.enterContext(mock.patch.object(calls, "READ_ATTEMPTS", 2))
        count = iter(range(100))

        async def restless():
            return 200, bytes([97 + next(count)]) * size

        emulator.answers["/x"] = restless
        with self.assertRaisesRegex(ContainerCallError, "changed between its pieces, 2 times"):
            await self.serve(emulator)("GET", "/x")
        self.assertEqual(next(count), 4)

    async def test_a_request_that_changes_something_is_sent_once(self):
        self.enterContext(mock.patch.object(calls, "CHUNK_BYTES", 1000))
        emulator = Emulator()
        emulator.answers["/x"] = (200, b"a" * 1001)
        with mock.patch.object(calls, "MAX_ANSWER_BYTES", 1000):
            status, body = await self.serve(emulator)("POST", "/x", {"a": 1})
        self.assertEqual((status, type(body), body), (200, Unread, {}))
        self.assertEqual(emulator.calls, [("POST", "/x")])

    async def test_small_and_empty_answers(self):
        emulator = Emulator()
        for body, parsed in ((b"", {"raw": ""}), (b"<html>", {"raw": "<html>"}), (b'{"a": "\xc3\xa9"}', {"a": "é"})):
            emulator.answers["/x"] = (503, body)
            self.assertEqual(await self.serve(emulator)("GET", "/x?after=1"), (503, parsed))


class UnpackTest(unittest.IsolatedAsyncioTestCase):
    """What the scorer makes of output that is not what the script writes."""

    async def answer(self, body, packed=None, method="GET", line="", **head):
        packed = base64.b64encode(gzip.compress(body) if packed is None else packed).decode()
        head = {"status": 200, "size": len(body), "sha256": hashlib.sha256(body).hexdigest(), "piece": len(body), "packed": len(packed), **head}

        async def run(_):
            return (line or json.dumps(head)) + "\n" + packed

        return await container_call(run, method, "/x")

    async def test_only_one_whole_piece_of_the_length_given_is_taken(self):
        body, digest = b"[1]", hashlib.sha256(b"[1]").hexdigest()
        whole = gzip.compress(body)
        self.assertEqual(await self.answer(body), (200, [1]))
        for name, options in {
            "trailing bytes": {"packed": whole + b"x"}, "a second stream": {"packed": whole + whole}, "incomplete": {"packed": whole[:-1]},
            "wrong checksum": {"packed": whole[:-8] + b"\0" * 8}, "short piece": {"packed": gzip.compress(b"[1")}, "long piece": {"packed": gzip.compress(b"[1] ")},
            "no piece": {"packed": b""}, "piece shorter than asked for": {"size": 4}, "piece above the size": {"size": 2}, "size as text": {"size": "3"}, "size as bool": {"size": True},
            "negative": {"status": -1}, "wrong hash": {"sha256": "0" * 64}, "hash of another shape": {"sha256": "x"},
            "header not an object": {"line": "[]"}, "long header": {"line": json.dumps({"status": 200, "size": 3, "sha256": digest, "piece": 3, "packed": len(base64.b64encode(whole))}).ljust(1025)},
        }.items():
            with self.subTest(name), self.assertRaises(ContainerCallError):
                await self.answer(body, **options)

    async def test_a_gzip_bomb_is_not_inflated(self):
        bomb = gzip.compress(bytes(300 * 1024 * 1024), 1)
        tracemalloc.start()
        self.addCleanup(tracemalloc.stop)
        for size in (3, 300 * 1024 * 1024):
            for piece in (3, size):
                with self.assertRaises(ContainerCallError):
                    await self.answer(b"[1]", packed=bomb, size=size, piece=piece)
        self.assertLess(tracemalloc.get_traced_memory()[1], 32 * 1024 * 1024)


if __name__ == "__main__":
    unittest.main()
