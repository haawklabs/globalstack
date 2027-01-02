"""Client for the GlobalStack grader interface. Standard library only."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from decimal import Decimal
from pathlib import Path
from typing import Any, Awaitable, Callable

GRADER_PORT = 10020
TOKEN_ENV = "GLOBALSTACK_GRADER_TOKEN"
TOKEN_FILE_ENV = "GLOBALSTACK_GRADER_TOKEN_FILE"
URL_ENV = "GLOBALSTACK_GRADER_URL"

Transport = Callable[[str, str, Any], Awaitable[tuple[int, Any]]]

# A larger resource comes alone on its page. Through the emulator container a page above 6 MiB is read in pieces, see container_call.py.
RESOURCE_PAGE_BYTES = 2 * 1024 * 1024

# Leaves 15 seconds of the transport budget: two for cut requests, five for storage reads, and eight for the freeze.
MAX_DRAIN_MS = 15_000

# How long to ask for the receipt after the call that seals got no answer: the longest drain, the 2 seconds a seal waits
# for the requests it cut off, five for storage reads and eight for the freeze.
SEAL_WAIT_SECONDS = 30
SEAL_POLL_SECONDS = 0.5

SEAL_DISAGREEMENT = "the last entry is not the seal the receipt describes"
_SEAL_FIELDS = ("stateHash", "resources", "drained", "cut", "refused")
_OPTIONAL_SEAL_FIELDS = ("profile", "unfinished", "unrecordedWrites", "privateStorageAccess", "cutConnections", "unrecordedConnections")
_SEALED_CHAIN = ("chainId", "genesis", "head", "count")


class GraderError(RuntimeError):
    def __init__(self, method: str, path: str, status: int, body: Any):
        super().__init__(f"grader {method} {path} answered {status}: {json.dumps(body)[:300]}")
        self.status = status
        self.body = body


class SealMismatch(GraderError):
    """The frozen copy was read and is not what the receipt describes."""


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


_SURROGATE = re.compile("[\ud800-\udfff]")


def _js_string(text: str) -> str:
    # Joins a high and a low surrogate that arrived as two code points, as a JavaScript string holds them.
    text = text.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "surrogatepass")
    # Python escapes the same characters the same way, except a surrogate left without its other half.
    return _SURROGATE.sub(lambda match: f"\\u{ord(match.group()):04x}", json.dumps(text, ensure_ascii=False))


def _js_number(value: int | float) -> str:
    if isinstance(value, int) and abs(value) <= 2**53:
        return str(value)
    number = float(value)
    if number != number or number in (float("inf"), float("-inf")):
        raise ValueError("not a JSON number")
    if number == 0:
        return "0"
    sign, digits, exponent = Decimal(repr(abs(number))).as_tuple()
    text = "".join(map(str, digits)).rstrip("0")
    point = len(digits) + exponent
    size = len(text)
    if size <= point <= 21:
        body = text + "0" * (point - size)
    elif 0 < point <= 21:
        body = f"{text[:point]}.{text[point:]}"
    elif -6 < point <= 0:
        body = "0." + "0" * -point + text
    else:
        mantissa = text[0] + ("." + text[1:] if size > 1 else "")
        body = f"{mantissa}e{'+' if point > 0 else '-'}{abs(point - 1)}"
    return ("-" if number < 0 else "") + body


def canonical_json(value: Any) -> str:
    """The text JavaScript's JSON.stringify gives for a parsed JSON value, with keys in the order received."""
    parts: list[str] = []
    # Pairs of a value still to write and None, or None and text to write as it is. An agent can nest deeper than Python recurses.
    pending: list[tuple[Any, str | None]] = [(value, None)]
    while pending:
        item, text = pending.pop()
        if text is not None:
            parts.append(text)
        elif item is None:
            parts.append("null")
        elif item is True:
            parts.append("true")
        elif item is False:
            parts.append("false")
        elif isinstance(item, str):
            parts.append(_js_string(item))
        elif isinstance(item, (int, float)):
            parts.append(_js_number(item))
        elif isinstance(item, (list, dict)):
            opening, closing = "[]" if isinstance(item, list) else "{}"
            parts.append(opening)
            inner: list[tuple[Any, str | None]] = []
            for index, key in enumerate(item):
                named = isinstance(item, dict)
                inner.append((None, ("," if index else "") + (_js_string(key) + ":" if named else "")))
                inner.append((item[key] if named else key, None))
            pending.append((None, closing))
            pending.extend(reversed(inner))
        else:
            raise TypeError(f"not a JSON value: {type(item).__name__}")
    return "".join(parts)


def entry_hash(previous: str, entry: dict[str, Any]) -> str:
    body = {key: value for key, value in entry.items() if key != "hash"}
    return hashlib.sha256((previous + canonical_json(body)).encode("utf-8")).hexdigest()


def verify_chain(pages: list[dict[str, Any]]) -> ChainCheck:
    """Checks the pages of one read of /grader/v1/activity, oldest first. Never raises: a malformed page fails the check."""
    try:
        return _verify_chain(pages)
    except Exception as error:
        return ChainCheck(False, 0, f"malformed activity page: {type(error).__name__}")


def _verify_chain(pages: list[dict[str, Any]]) -> ChainCheck:
    if not pages:
        return ChainCheck(False, 0, "no activity page")
    first = pages[0]
    chain_id = first.get("chainId")
    dropped = first.get("dropped") or 0
    result = ChainCheck(False, 0, chain_id=chain_id, head=pages[-1].get("head"), dropped=dropped)

    def fail(reason: str) -> ChainCheck:
        result.reason = reason
        return result

    if type(dropped) is not int or dropped < 0:
        return fail("dropped is not a count")
    if not isinstance(chain_id, str) or first.get("genesis") != genesis_hash(chain_id):
        return fail("genesis is not the hash of the chain ID")
    expected_start = first.get("lastDroppedHash") if dropped else first.get("genesis")
    previous = first.get("previousHash")
    if not isinstance(previous, str) or previous != expected_start:
        return fail("the first page does not start at the genesis or the last dropped entry")

    seq = dropped
    for page in pages:
        if page.get("chainId") != chain_id:
            return fail("the chain changed between pages")
        if page.get("previousHash") != previous:
            return fail("a page does not continue from the page before")
        for entry in page.get("entries", []):
            if type(entry.get("seq")) is not int or entry["seq"] != seq + 1:
                return fail(f"sequence number {seq + 1} is missing")
            previous = entry_hash(previous, entry)
            if previous != entry.get("hash"):
                return fail(f"hash mismatch at seq {seq + 1}")
            seq += 1
            result.count += 1
    last = pages[-1]
    if last.get("nextAfter") is not None:
        return fail("the last page is not the end of the log")
    if previous != last.get("head"):
        return fail("the last entry is not the head")
    if seq != last.get("count"):
        return fail("the last sequence number is not the entry count")
    result.ok = True
    return result


@dataclass
class Activity:
    """
    One read of the activity log. `entries` are the chain's own: an arrival and a completion for each request.
    `requests` are the completed requests, each arrival with what its completion added, and the markers; checks
    read these. A completion with status 0 is a request whose connection went away before an answer.
    `open` counts arrivals that had no completion when the log was read.
    """

    pages: list[dict[str, Any]]
    entries: list[dict[str, Any]] = field(default_factory=list)
    chain: ChainCheck = field(default_factory=lambda: ChainCheck(False, 0))
    requests: list[dict[str, Any]] = field(default_factory=list)
    open: int = 0


def join_requests(entries: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], int, int, int]:
    """
    Completed requests in the order they completed, the number still open, the completions that name no open
    arrival of their listener, and the entries of no known phase.
    """
    arrivals: dict[Any, dict[str, Any]] = {}
    requests: list[dict[str, Any]] = []
    orphans = unknown = 0
    for entry in entries:
        fields = {key: value for key, value in entry.items() if key not in ("hash", "phase")}
        if entry.get("phase") == "arrival":
            arrivals[entry.get("seq")] = fields
        elif entry.get("phase") == "marker":
            requests.append(fields)
        elif entry.get("phase") == "seal":
            continue
        elif entry.get("phase") != "completion":
            unknown += 1
        else:
            arrival = arrivals.get(entry.get("arrival"))
            if arrival is None or arrival.get("listener") != entry.get("listener"):
                orphans += 1
                continue
            del arrivals[entry.get("arrival")]
            outcome = {key: value for key, value in fields.items() if key not in ("seq", "time", "arrival", "listener")}
            requests.append({**arrival, **outcome, "completedSeq": entry.get("seq"), "completedAt": entry.get("time")})
    return requests, len(arrivals), orphans, unknown


def refused_requests(summary: Any) -> int | None:
    """Requests turned away from a full log since its chain started, or None when the summary does not say."""
    activity = summary.get("activity") if isinstance(summary, dict) else None
    refused = activity.get("refused") if isinstance(activity, dict) else None
    count = refused.get("count") if isinstance(refused, dict) else None
    return count if type(count) is int else None


def require_none_refused(summary: Any) -> None:
    """Raises when a full log turned requests away: they were not carried out, and the log does not show them."""
    count = refused_requests(summary)
    if count != 0:
        raise RuntimeError("the summary does not count refused requests" if count is None
                           else f"{count} requests were refused because the activity log is full")


def _require_same_seal(path: str, answer: dict[str, Any], receipt: dict[str, Any], said: str) -> None:
    if any(key not in answer for key in _SEALED_CHAIN):
        raise GraderError("GET", path, 200, {"error": "the answer does not name a sealed chain"})
    if any(answer[key] != receipt.get(key) for key in _SEALED_CHAIN):
        raise SealMismatch("GET", path, 200, {"error": said})


def _segment(name: str) -> str:
    return urllib.parse.quote(name, safe="")


class GraderClient:
    def __init__(self, transport: Transport):
        self._send = transport

    async def request(self, method: str, path: str, body: Any = None, ok: tuple[int, ...] = (200, 201)) -> Any:
        try:
            status, parsed = await self._send(method, path, body)
        except RecursionError as error:
            raise GraderError(method, path, 0, {"error": "the answer nests deeper than this Python can parse"}) from error
        if status not in ok:
            raise GraderError(method, path, status, parsed)
        return parsed

    async def summary(self) -> dict[str, Any]:
        return await self.request("GET", "/grader/v1/summary")

    async def resources(self, page_bytes: int = RESOURCE_PAGE_BYTES, **filters: str) -> list[dict[str, Any]]:
        """Stored resources, read in pages of about `page_bytes`. Filters: subscription, resourceGroup, type."""
        return await self._resource_pages("/grader/v1/resources", page_bytes, filters)

    async def _resource_pages(self, path: str, page_bytes: int, filters: dict[str, str]) -> list[dict[str, Any]]:
        stored: list[dict[str, Any]] = []
        after = count = None
        while True:
            query = {key: value for key, value in filters.items() if value} | {"maxBytes": str(page_bytes)}
            if after is not None:
                query["after"] = after
            answer = await self.request("GET", path + "?" + urllib.parse.urlencode(query))
            # The live list can change. A count that moves between pages means the pages are not one list.
            if count is not None and answer["count"] != count:
                raise GraderError("GET", path, 200, {"error": "the resource list changed between pages"})
            count = answer["count"]
            stored += answer["value"]
            after = answer.get("nextAfter")
            # More pages than the count allows would never end: the count bounds the read.
            if len(stored) > count or (after is not None and len(stored) == count):
                raise GraderError("GET", path, 200, {"error": "the pages hold more than the list"})
            if after is None or not answer["value"]:
                break
        if len(stored) != count:
            raise GraderError("GET", path, 200, {"error": "the pages do not add up to the list"})
        return stored

    async def activity(self, page_size: int = 1000) -> Activity:
        """Reads the whole log in pages and verifies its hash chain."""
        return await self._activity_pages("/grader/v1/activity", page_size)

    async def _activity_pages(self, path: str, page_size: int, receipt: dict[str, Any] | None = None) -> Activity:
        pages: list[dict[str, Any]] = []
        after = None
        while True:
            query = f"?limit={page_size}" + (f"&after={after}" if after is not None else "")
            page = await self.request("GET", path + query)
            pages.append(page)
            after = page.get("nextAfter")
            if after is None:
                break
        if receipt is not None:
            for page in pages:
                _require_same_seal(path, page, receipt, "the log is not the one the receipt was given for")
        chain = verify_chain(pages)
        # Entries of a log that does not verify are not handed on as evidence.
        entries = [entry for page in pages for entry in page["entries"]] if chain.ok else []
        requests, still_open, orphans, unknown = join_requests(entries)
        unsealed = False
        if receipt is not None and chain.ok:
            last = entries[-1] if entries else {}
            fields = _SEAL_FIELDS + tuple(key for key in _OPTIONAL_SEAL_FIELDS if key in last or key in receipt)
            unsealed = (
                last.get("phase") != "seal" or not isinstance(last.get("time"), str)
                or last["time"] != receipt.get("sealed")
                or any(key not in last or key not in receipt or type(last[key]) is not type(receipt[key])
                       or last[key] != receipt[key] for key in fields)
                # Python takes true for 1, also inside the observation.
                or canonical_json(last.get("privateStorageAccess")) != canonical_json(receipt.get("privateStorageAccess"))
            )
        # Every completion follows its arrival in a whole log, so one without it means the log is not what was written.
        # An entry of any other phase than arrival, completion, marker or seal is never what was written.
        reason = (f"{unknown} entries have no known phase" if unknown
                  else f"{orphans} completions name no arrival" if orphans and not chain.dropped
                  else SEAL_DISAGREEMENT if unsealed else None)
        if reason:
            chain = ChainCheck(False, chain.count, reason, chain.chain_id, chain.head, chain.dropped)
            entries, requests, still_open = [], [], 0
        return Activity(pages, entries, chain, requests, still_open)

    async def seal(self, drain_ms: int | None = None, chain_id: str | None = None) -> dict[str, Any]:
        """Ends the run and returns the receipt. Sent again, it returns the same receipt. `drain_ms` is at most 15000.
        With `chain_id` an instance on another activity chain answers 409 and is not sealed.

        A call that ends without an answer, by a timeout or a lost connection, may have sealed the instance all the same:
        the receipt is then asked for during `SEAL_WAIT_SECONDS`, and the first error is raised when none appears.
        """
        if drain_ms is not None and not 0 <= drain_ms <= MAX_DRAIN_MS:
            raise ValueError(f"drain_ms must be from 0 to {MAX_DRAIN_MS}")
        try:
            query = {"drainMs": drain_ms, "chainId": chain_id}
            query = urllib.parse.urlencode({key: value for key, value in query.items() if value is not None})
            return await self.request("POST", "/grader/v1/seal" + (f"?{query}" if query else ""))
        except GraderError:
            raise
        except Exception:  # noqa: BLE001 - each transport has its own errors for a call without an answer
            receipt = await self._late_receipt()
            if receipt is None:
                raise
            if chain_id is not None and receipt.get("chainId") != chain_id:
                raise SealMismatch("GET", "/grader/v1/seal", 200, {"error": "the receipt is for another activity chain"})
            return receipt

    async def _late_receipt(self) -> dict[str, Any] | None:
        clock = asyncio.get_running_loop().time
        deadline = clock() + SEAL_WAIT_SECONDS
        while (left := deadline - clock()) > 0:
            try:
                return await asyncio.wait_for(self.request("GET", "/grader/v1/seal"), left)
            except Exception:  # noqa: BLE001 - not sealed yet, or still busy with the copy
                await asyncio.sleep(min(SEAL_POLL_SECONDS, max(0, deadline - clock())))
        return None

    async def sealed_resources(self, receipt: dict[str, Any] | None = None, page_bytes: int = RESOURCE_PAGE_BYTES) -> list[dict[str, Any]]:
        """The resources frozen by the seal that `receipt` was given for, or by the current one. Raises when they are not."""
        path = "/grader/v1/seal/resources"
        receipt = receipt if receipt is not None else await self.request("GET", "/grader/v1/seal")
        stored = await self._resource_pages(path, page_bytes, {})
        try:
            state_hash = hashlib.sha256(canonical_json(stored).encode("utf-8")).hexdigest()
        except (RecursionError, TypeError, ValueError) as error:
            raise GraderError("GET", path, 200, {"error": f"the resources cannot be hashed: {type(error).__name__}"}) from error
        if state_hash != receipt.get("stateHash") or len(stored) != receipt.get("resources"):
            raise SealMismatch("GET", path, 200, {"error": "the resources do not hash to the stateHash of the receipt"})
        # The pages do not name their chain, and two runs can end in the same state.
        current = await self.request("GET", "/grader/v1/seal")
        _require_same_seal("/grader/v1/seal", current, receipt, "the instance was sealed again after the receipt was given")
        return stored

    async def sealed_activity(self, receipt: dict[str, Any] | None = None, page_size: int = 1000) -> Activity:
        """
        The log frozen by the seal that `receipt` was given for, or by the current one. Raises when it is another log.
        Its chain is verified and must end at the seal entry the receipt describes.
        """
        receipt = receipt if receipt is not None else await self.request("GET", "/grader/v1/seal")
        return await self._activity_pages("/grader/v1/seal/activity", page_size, receipt)

    async def reset(self, clear_faults: bool = False) -> dict[str, Any]:
        return await self.request("POST", "/grader/v1/reset" + ("?faults=clear" if clear_faults else ""))

    async def prepare_private_storage(self, request: dict[str, Any]) -> dict[str, Any]:
        """Puts the blob whose reads the seal observes. Only an emulator of the private storage task needs this."""
        return await self.request("POST", "/grader/v1/private-storage/prepare", request)

    async def save_snapshot(self, name: str) -> dict[str, Any]:
        return await self.request("PUT", f"/grader/v1/snapshots/{_segment(name)}")

    async def restore_snapshot(self, name: str, replay: bool = False) -> dict[str, Any]:
        """With `replay` the agent-facing listeners carry out only requests that present the `replayKey` of the answer."""
        return await self.request("POST", f"/grader/v1/snapshots/{_segment(name)}/restore" + ("?replay=1" if replay else ""))

    async def snapshots(self) -> list[dict[str, Any]]:
        return (await self.request("GET", "/grader/v1/snapshots"))["value"]

    async def delete_snapshot(self, name: str) -> dict[str, Any]:
        return await self.request("DELETE", f"/grader/v1/snapshots/{_segment(name)}")

    async def set_faults(self, plan: dict[str, Any]) -> dict[str, Any]:
        return await self.request("PUT", "/grader/v1/faults", plan)

    async def faults(self) -> dict[str, Any]:
        return await self.request("GET", "/grader/v1/faults")

    async def clear_faults(self) -> dict[str, Any]:
        return await self.request("DELETE", "/grader/v1/faults")
