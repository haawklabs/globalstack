"""Client for the GlobalStack grader interface. Standard library only."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Awaitable, Callable

GRADER_PORT = 10020
TOKEN_ENV = "GLOBALSTACK_GRADER_TOKEN"
TOKEN_FILE_ENV = "GLOBALSTACK_GRADER_TOKEN_FILE"
URL_ENV = "GLOBALSTACK_GRADER_URL"

Transport = Callable[[str, str, Any], Awaitable[tuple[int, Any]]]


class GraderError(RuntimeError):
    def __init__(self, method: str, path: str, status: int, body: Any):
        super().__init__(f"grader {method} {path} answered {status}: {json.dumps(body)[:300]}")
        self.status = status
        self.body = body


def grader_token() -> str:
    """Token from the environment of this process or from the file it names."""
    token = os.environ.get(TOKEN_ENV, "").strip()
    if not token and os.environ.get(TOKEN_FILE_ENV):
        token = Path(os.environ[TOKEN_FILE_ENV]).read_text(encoding="utf-8").strip()
    if len(token) < 32:
        raise RuntimeError(f"Set {TOKEN_ENV} or {TOKEN_FILE_ENV} to a token of at least 32 characters.")
    return token


def http_transport(base_url: str | None = None, token: str | None = None, timeout: float = 30) -> Transport:
    """Calls a grader listener this process can reach directly."""
    base = (base_url or os.environ.get(URL_ENV) or f"http://127.0.0.1:{GRADER_PORT}").rstrip("/")
    bearer = token or grader_token()

    def call(method: str, path: str, body: Any) -> tuple[int, Any]:
        data = None if body is None else json.dumps(body).encode("utf-8")
        request = urllib.request.Request(base + path, data=data, method=method)
        request.add_header("Authorization", f"Bearer {bearer}")
        if data is not None:
            request.add_header("Content-Type", "application/json")
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            with opener.open(request, timeout=timeout) as response:
                return response.status, _parse(response.read())
        except urllib.error.HTTPError as error:
            return error.code, _parse(error.read())

    async def send(method: str, path: str, body: Any = None) -> tuple[int, Any]:
        return await asyncio.to_thread(call, method, path, body)

    return send


def _parse(raw: bytes) -> Any:
    text = raw.decode("utf-8")
    try:
        return json.loads(text)
    except ValueError:
        return {"raw": text}


@dataclass
class ChainCheck:
    ok: bool
    count: int
    reason: str | None = None
    chain_id: str | None = None
    head: str | None = None
    dropped: int = 0


def genesis_hash(chain_id: str) -> str:
    return hashlib.sha256(f"globalstack-grader-activity:{chain_id}".encode("utf-8")).hexdigest()


def entry_hash(previous: str, entry: dict[str, Any]) -> str:
    body = {key: value for key, value in entry.items() if key != "hash"}
    text = json.dumps(body, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256((previous + text).encode("utf-8")).hexdigest()


def verify_chain(pages: list[dict[str, Any]]) -> ChainCheck:
    """Checks the pages of one read of /grader/v1/activity, oldest first."""
    if not pages:
        return ChainCheck(False, 0, "no activity page")
    first = pages[0]
    chain_id = first.get("chainId")
    dropped = first.get("dropped") or 0
    result = ChainCheck(False, 0, chain_id=chain_id, head=pages[-1].get("head"), dropped=dropped)

    def fail(reason: str) -> ChainCheck:
        result.reason = reason
        return result

    if not isinstance(chain_id, str) or first.get("genesis") != genesis_hash(chain_id):
        return fail("genesis is not the hash of the chain ID")
    expected_start = first.get("lastDroppedHash") if dropped else first.get("genesis")
    if first.get("previousHash") != expected_start:
        return fail("the first page does not start at the genesis or the last dropped entry")

    previous = first["previousHash"]
    seq = None
    for page in pages:
        if page.get("chainId") != chain_id:
            return fail("the chain changed between pages")
        if page.get("previousHash") != previous:
            return fail("a page does not continue from the page before")
        for entry in page.get("entries", []):
            if seq is not None and entry.get("seq") != seq + 1:
                return fail(f"sequence gap after {seq}")
            previous = entry_hash(previous, entry)
            if previous != entry.get("hash"):
                return fail(f"hash mismatch at seq {entry.get('seq')}")
            seq = entry["seq"]
            result.count += 1
    last = pages[-1]
    if last.get("nextAfter") is not None:
        return fail("the last page is not the end of the log")
    if previous != last.get("head"):
        return fail("the last entry is not the head")
    if seq is not None and seq != last.get("count"):
        return fail("the last sequence number is not the entry count")
    result.ok = True
    return result


@dataclass
class Activity:
    pages: list[dict[str, Any]]
    entries: list[dict[str, Any]] = field(default_factory=list)
    chain: ChainCheck = field(default_factory=lambda: ChainCheck(False, 0))


class GraderClient:
    def __init__(self, transport: Transport):
        self._send = transport

    async def request(self, method: str, path: str, body: Any = None, ok: tuple[int, ...] = (200, 201)) -> Any:
        status, parsed = await self._send(method, path, body)
        if status not in ok:
            raise GraderError(method, path, status, parsed)
        return parsed

    async def summary(self) -> dict[str, Any]:
        return await self.request("GET", "/grader/v1/summary")

    async def resources(self, **filters: str) -> list[dict[str, Any]]:
        """Stored resources. Filters: subscription, resourceGroup, type."""
        query = urllib.parse.urlencode({key: value for key, value in filters.items() if value})
        answer = await self.request("GET", "/grader/v1/resources" + (f"?{query}" if query else ""))
        return answer["value"]

    async def activity(self, page_size: int = 1000) -> Activity:
        """Reads the whole log in pages and verifies its hash chain."""
        pages: list[dict[str, Any]] = []
        after = None
        while True:
            query = f"?limit={page_size}" + (f"&after={after}" if after is not None else "")
            page = await self.request("GET", "/grader/v1/activity" + query)
            pages.append(page)
            after = page.get("nextAfter")
            if after is None:
                break
        entries = [entry for page in pages for entry in page.get("entries", [])]
        return Activity(pages, entries, verify_chain(pages))

    async def reset(self, clear_faults: bool = False) -> dict[str, Any]:
        return await self.request("POST", "/grader/v1/reset" + ("?faults=clear" if clear_faults else ""))

    async def save_snapshot(self, name: str) -> dict[str, Any]:
        return await self.request("PUT", f"/grader/v1/snapshots/{name}")

    async def restore_snapshot(self, name: str) -> dict[str, Any]:
        return await self.request("POST", f"/grader/v1/snapshots/{name}/restore")

    async def snapshots(self) -> list[dict[str, Any]]:
        return (await self.request("GET", "/grader/v1/snapshots"))["value"]

    async def delete_snapshot(self, name: str) -> dict[str, Any]:
        return await self.request("DELETE", f"/grader/v1/snapshots/{name}")

    async def set_faults(self, plan: dict[str, Any]) -> dict[str, Any]:
        return await self.request("PUT", "/grader/v1/faults", plan)

    async def faults(self) -> dict[str, Any]:
        return await self.request("GET", "/grader/v1/faults")

    async def clear_faults(self) -> dict[str, Any]:
        return await self.request("DELETE", "/grader/v1/faults")
