import asyncio
import unittest
from unittest.mock import AsyncMock, patch

from globalstack_inspect.provisioning import retry_delay, wait_ready


def result(state, retry=None):
    return {"properties": {"provisioningState": state}}, retry


class ProvisioningTests(unittest.IsolatedAsyncioTestCase):
    async def test_intermediate_states_and_server_delay(self):
        read = AsyncMock(side_effect=[result("Creating"), result("Updating", "1"), result("Succeeded")])
        with patch("asyncio.sleep", new_callable=AsyncMock) as sleep:
            self.assertEqual(await wait_ready(read), 3)
        self.assertEqual([args[0][0] for args in sleep.call_args_list], [0.005, 1])
        self.assertTrue(all(0 < args[0][0] <= 2.5 for args in read.call_args_list))

    async def test_never_shorten_retry_after_or_spin(self):
        read = AsyncMock(return_value=result("Creating"))
        with self.assertRaises(TimeoutError):
            await wait_ready(read, "3")
        read.assert_not_called()
        with patch("asyncio.sleep", new_callable=AsyncMock):
            with self.assertRaises(TimeoutError):
                await wait_ready(read)
        self.assertEqual(read.await_count, 50)

    async def test_deadline_after_scheduler_delay(self):
        read = AsyncMock()
        with patch("globalstack_inspect.provisioning.time") as clock, patch("asyncio.sleep", new_callable=AsyncMock):
            clock.monotonic.side_effect = [10, 10, 13]
            with self.assertRaises(TimeoutError):
                await wait_ready(read, "1")
        read.assert_not_called()

    async def test_terminal_failure_and_cancellation(self):
        for state in ("Failed", "Canceled"):
            read = AsyncMock(return_value=result(state))
            with self.assertRaises(RuntimeError):
                await wait_ready(read)
            read.assert_awaited_once()
        for error in (asyncio.CancelledError(), ConnectionError(), AssertionError("429")):
            read = AsyncMock(side_effect=error)
            with self.assertRaises(type(error)):
                await wait_ready(read)
            read.assert_awaited_once()

    def test_retry_date_and_bad_headers(self):
        with patch("time.time", return_value=1):
            self.assertEqual(retry_delay("Thu, 01 Jan 1970 00:00:03 GMT"), 2)
        with self.assertRaises(ValueError):
            retry_delay("bad")
