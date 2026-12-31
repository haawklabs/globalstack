"""Carries one HTTP answer out of the emulator container in pieces. No framework import."""

from __future__ import annotations

import base64
import hashlib
import json
import re
import zlib
from typing import Any, Awaitable, Callable

from .grader import _parse

# As gzip in base64 a piece that does not compress takes a little over 8 MiB, under the 10 MiB of output Inspect keeps from one call.
CHUNK_BYTES = 6 * 1024 * 1024
# The longest header line that is read. The scripts write about 150 characters.
HEAD_CHARACTERS = 1024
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
const raw = Buffer.concat(size > maxBytes ? [] : piece);
const packed = size > maxBytes ? '' : gzipSync(raw).toString('base64');
process.stdout.write(`${JSON.stringify({ status, size, sha256, piece: raw.length, packed: packed.length })}\\n${packed}`);
"""

# The emulator container holds the token in its own environment.
GRADER_CALL = _REQUEST + """
const [method, path, port, body] = request;
const headers = { authorization: `Bearer ${process.env.GLOBALSTACK_GRADER_TOKEN}` };
if (body) headers['content-type'] = 'application/json';
if (method === 'GET') headers.range = `bytes=${offset}-${offset + chunkBytes - 1}`;
const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body: body || undefined });
""" + _ANSWER

# With role checks on, the emulator container holds the administrator's token in its environment too.
ARM_CALL = _REQUEST + """
const [method, path, body, replayKey] = request;
const port = process.env.GLOBALSTACK_ARM_PORT || 4770;
const token = process.env.GLOBALSTACK_ROLE_CHECKS === 'true' ? process.env.GLOBALSTACK_AZURE_ACCESS_TOKEN : 'globalstack-local-token';
const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
if (replayKey) headers['x-globalstack-replay-key'] = replayKey;
const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body: body || undefined });
""" + _ANSWER


class ContainerCallError(RuntimeError):
    """An answer that could not be carried out of the container whole."""


class AnswerTooLarge(ContainerCallError):
    """The emulator answered, with more than is read through the container."""


class Unread(dict):
    """Stands for the body of a request that was carried out once and answered more than one call brings back.

    It has none of the fields of a real answer, so a caller that needs one finds it missing and has to read the state with a GET.
    """


def _mib(size: int) -> str:
    return f"{size / 1024 / 1024:g} MiB"


def _packed_limit() -> int:
    # What gzip adds to bytes that do not compress is far below a thousandth and 1000 bytes. Base64 makes four characters of three bytes.
    return (CHUNK_BYTES + CHUNK_BYTES // 1000 + 1000) * 4 // 3 + 4


def _unpack(output: str) -> tuple[dict[str, Any], bytes]:
    """The header and the piece in the output of one call. Nothing is decoded before the header is known to be sane."""
    try:
        end = output.index("\n", 0, HEAD_CHARACTERS + 1)
        head = json.loads(output[:end])
        status, size, digest, length, packed = (head[key] for key in ("status", "size", "sha256", "piece", "packed"))
        if any(type(number) is not int or number < 0 for number in (status, size, length, packed)):
            raise ValueError("a number is not one")
        if type(digest) is not str or not re.fullmatch("[0-9a-f]{64}", digest):
            raise ValueError("no hash")
        if length > min(size, CHUNK_BYTES) or packed > _packed_limit() or len(output) - end - 1 != packed:
            raise ValueError("a length is out of bounds")
        piece = b""
        if packed:
            unzip = zlib.decompressobj(wbits=31)
            piece = unzip.decompress(base64.b64decode(output[end + 1:], validate=True), length + 1)
            if not unzip.eof or unzip.unused_data:
                raise ValueError("not one whole stream")
        if len(piece) != length:
            raise ValueError("not the length the header gives")
        return {"status": status, "size": size, "sha256": digest}, piece
    except (ValueError, KeyError, TypeError, zlib.error) as error:
        raise ContainerCallError(f"the output of the call is not a whole answer: {len(output)} characters arrived. "
                                 f"The sandbox must keep {_packed_limit() + HEAD_CHARACTERS} bytes of output from one call") from error


async def container_call(run: Callable[[list[str]], Awaitable[str]], method: str, path: str, *rest: str) -> tuple[int, Any]:
    """Status and parsed body of one request. `run` runs a script above in the container with the arguments it is given
    and returns its output.

    A GET whose answer is larger than `CHUNK_BYTES` is sent again for each further piece. Every piece comes with the hash
    of the whole answer it was cut from, so pieces of different answers are never joined. The grader sends a range of a
    frozen page; of a live answer it sends the whole each time, and the script cuts the piece out.

    Any other request is sent once, whatever it answers: an answer larger than `CHUNK_BYTES` gives its status and `Unread`.
    """
    what = f"{method} {path.split('?')[0]}"
    for _ in range(READ_ATTEMPTS):
        first, body = None, bytearray()
        while True:
            head, piece = _unpack(await run([str(len(body)), str(CHUNK_BYTES), str(MAX_ANSWER_BYTES), method, path, *rest]))
            size = head["size"]
            if method != "GET" and size > CHUNK_BYTES:
                return head["status"], Unread()
            if size > MAX_ANSWER_BYTES:
                raise AnswerTooLarge(f"{what} answered more than {_mib(MAX_ANSWER_BYTES)}, the most that is read through the container")
            if first is not None and head != first:
                break
            first = head
            if len(piece) != min(CHUNK_BYTES, size - len(body)):
                raise ContainerCallError(f"{what}: the pieces of the answer do not add up to it")
            body += piece
            if len(body) == size:
                if hashlib.sha256(body).hexdigest() != head["sha256"]:
                    raise ContainerCallError(f"{what}: the pieces of the answer do not add up to it")
                return head["status"], _parse(bytes(body))
    raise ContainerCallError(f"{what}: the answer changed between its pieces, {READ_ATTEMPTS} times")
