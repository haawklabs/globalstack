"""Carries one HTTP answer out of the emulator container in pieces. No framework import."""

from __future__ import annotations

import base64
import hashlib
import json
import zlib
from typing import Any, Awaitable, Callable

from .grader import _parse

# As base64 a piece that does not compress takes 8 MiB, under the 10 MiB of output Inspect keeps from one call.
CHUNK_BYTES = 6 * 1024 * 1024
# The largest answer that is read. The store has no limit of its own, so the reader needs one.
MAX_ANSWER_BYTES = 256 * 1024 * 1024
# How often a live answer that changes between its pieces is read from the start.
READ_ATTEMPTS = 3

# Each script makes `response`, and _ANSWER prints one piece of it: a line of JSON, then the piece as gzip in base64.
_REQUEST = """
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
const [offset, chunkBytes, maxBytes, ...request] = process.argv.slice(1).map((value, index) => (index < 3 ? Number(value) : value));
"""
_ANSWER = """
// A server that knows ranges sends the piece alone, with the size and the hash of the whole. Any other sends the whole.
const range = /^bytes (\\d+)-\\d+\\/(\\d+)$/.exec(response.headers.get('content-range') ?? '');
const hash = createHash('sha256'), piece = [];
let position = range ? Number(range[1]) : 0;
for await (const bytes of response.body ?? []) {
  const from = Math.max(0, offset - position), to = offset + chunkBytes - position;
  if (from < bytes.length && to > from) piece.push(bytes.subarray(from, to));
  position += bytes.length;
  if (position > maxBytes) break;
  if (!range) hash.update(bytes);
}
const size = range ? Number(range[2]) : position;
const sha256 = range ? response.headers.get('etag').slice(1, -1) : hash.digest('hex');
const status = response.status === 206 ? 200 : response.status;
const packed = size > maxBytes ? '' : gzipSync(Buffer.concat(piece)).toString('base64');
process.stdout.write(`${JSON.stringify({ status, size, sha256, packed: packed.length })}\\n${packed}`);
"""

# The emulator container holds the token in its own environment.
GRADER_CALL = _REQUEST + """
const [method, path, port, body] = request;
const headers = { authorization: `Bearer ${process.env.GLOBALSTACK_GRADER_TOKEN}` };
if (body) headers['content-type'] = 'application/json';
if (method === 'GET') headers.range = `bytes=${offset}-${offset + chunkBytes - 1}`;
const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body: body || undefined });
""" + _ANSWER

ARM_CALL = _REQUEST + """
const [method, path, body] = request;
const port = process.env.GLOBALSTACK_ARM_PORT || 4770;
const headers = { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' };
const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body: body || undefined });
""" + _ANSWER


class ContainerCallError(RuntimeError):
    """An answer that could not be carried out of the container whole."""


def _mib(size: int) -> str:
    return f"{size / 1024 / 1024:g} MiB"


def _unpack(output: str) -> tuple[dict[str, Any], bytes]:
    line, _, packed = output.partition("\n")
    try:
        head = json.loads(line)
        if len(packed) != head["packed"]:
            raise ValueError("cut")
        return head, zlib.decompress(base64.b64decode(packed), wbits=31) if packed else b""
    except (ValueError, KeyError, TypeError, zlib.error) as error:
        raise ContainerCallError(f"the output of the call is not a whole answer: {len(output)} characters arrived. "
                                 f"The sandbox must keep {_mib(CHUNK_BYTES * 4 // 3)} and a line of output from one call") from error


async def container_call(run: Callable[[list[str]], Awaitable[str]], method: str, path: str, *rest: str) -> tuple[int, Any]:
    """Status and parsed body of one request. `run` runs a script above in the container with the arguments it is given
    and returns its output.

    A GET whose answer is larger than `CHUNK_BYTES` is sent again for each further piece. Every piece comes with the hash
    of the whole answer it was cut from, so pieces of different answers are never joined. The grader sends a range of a
    frozen page; of a live answer it sends the whole each time, and the script cuts the piece out.
    """
    what = f"{method} {path.split('?')[0]}"
    for _ in range(READ_ATTEMPTS):
        first, body = None, bytearray()
        while True:
            head, piece = _unpack(await run([str(len(body)), str(CHUNK_BYTES), str(MAX_ANSWER_BYTES), method, path, *rest]))
            if head["size"] > MAX_ANSWER_BYTES:
                raise ContainerCallError(f"{what} answered more than {_mib(MAX_ANSWER_BYTES)}, the most that is read through the container")
            if first is not None and head != {**first, "packed": head["packed"]}:
                break
            first = head
            body += piece
            if len(body) == head["size"] and hashlib.sha256(body).hexdigest() == head["sha256"]:
                return head["status"], _parse(bytes(body))
            if not piece or len(body) >= head["size"]:
                raise ContainerCallError(f"{what}: the pieces of the answer do not add up to it")
            if method != "GET":
                raise ContainerCallError(f"{what} was carried out, but its answer is larger than {_mib(CHUNK_BYTES)}, the most that is read from a request that cannot be repeated")
    raise ContainerCallError(f"{what}: the answer changed between its pieces, {READ_ATTEMPTS} times")
