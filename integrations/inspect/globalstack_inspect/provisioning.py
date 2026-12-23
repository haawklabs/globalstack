"""Bounded polling for scripted storage exercises on the local ARM listener."""

import asyncio
import time
from email.utils import parsedate_to_datetime


def retry_delay(value):
    if value is None:
        return 0
    value = value.strip()
    if value.isascii() and value.isdecimal():
        return int(value)
    date = parsedate_to_datetime(value)
    if date.tzinfo is None:
        raise ValueError("Retry-After requires a timezone")
    return max(0, date.timestamp() - time.time())


async def wait_ready(read, retry_after=None):
    """Keep the 50-read budget, with early checks and a bounded backoff."""
    deadline = time.monotonic() + 2.5
    delay = 0
    for attempt in range(50):
        pause = max(delay, retry_delay(retry_after))
        if time.monotonic() + pause >= deadline:
            raise TimeoutError("provisioning exceeds the poll budget")
        if pause:
            await asyncio.sleep(pause)
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        obj, retry_after = await asyncio.wait_for(read(remaining), remaining)
        state = obj["properties"]["provisioningState"]
        if state == "Succeeded":
            return attempt + 1
        if state in {"Failed", "Canceled", "Cancelled"}:
            raise RuntimeError("provisioning " + state)
        delay = min(0.06, delay * 2 if delay else 0.005)
    raise TimeoutError("provisioning did not complete")
