import asyncio
import os
import unittest
from unittest.mock import patch

from globalstack_inspect.local_grader import local_transport


class TransportTest(unittest.IsolatedAsyncioTestCase):
    async def test_closed_destination(self):
        calls = []

        async def listener(reader, writer):
            headers = await reader.readuntil(b"\r\n\r\n")
            calls.append(writer.get_extra_info("sockname")[1])
            if b"GET /grader/v1/summary " in headers:
                reply = b"HTTP/1.1 200 OK\r\n\r\n{}"
            else:
                reply = f"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{other}/\r\n\r\n".encode()
            writer.write(reply)
            await writer.drain()
            writer.close()

        async with await asyncio.start_server(listener, "127.0.0.1", 0) as trap, \
                await asyncio.start_server(listener, "127.0.0.1", 0) as target:
            port = target.sockets[0].getsockname()[1]
            other = trap.sockets[0].getsockname()[1]
            url = f"http://127.0.0.1:{other}"
            with patch.dict(os.environ, GLOBALSTACK_GRADER_URL=url, HTTP_PROXY=url):
                send = local_transport(port, "x" * 40)
                self.assertEqual(await send("GET", "/grader/v1/summary"), (200, {}))
                with self.assertRaises(RuntimeError):
                    await send("GET", "/grader/v1/activity")
                with self.assertRaises(ValueError):
                    await send("GET", url)
        self.assertEqual(calls, [port, port])

    def test_configuration(self):
        for port in (0, -1, 65536, True, "443"):
            with self.assertRaises(ValueError):
                local_transport(port, "x" * 40)
        with self.assertRaises(ValueError):
            local_transport(10020, "")
