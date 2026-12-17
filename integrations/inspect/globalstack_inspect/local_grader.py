"""Loopback-only grader transport for trusted local training controllers."""

import asyncio
import http.client
import json

from .grader import Transport, _parse


def local_transport(port: int, token: str) -> Transport:
    """Use a fixed loopback socket. Ignore proxy and endpoint environment settings."""
    if type(port) is not int or not 1 <= port <= 65535:
        raise ValueError("expected a local TCP port")
    if not isinstance(token, str) or len(token) < 32 or not token.isascii() or not token.isprintable():
        raise ValueError("expected an explicit grader token")

    def call(method, path, body):
        if not path.startswith("/grader/v1/"):
            raise ValueError("expected a grader path")
        client = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
        try:
            data = None if body is None else json.dumps(body).encode()
            client.request(method, path, body=data, headers={
                "Authorization": "Bearer " + token, "Content-Type": "application/json",
            })
            response = client.getresponse()
            if 300 <= response.status < 400:
                raise RuntimeError("local grader redirects are disabled")
            return response.status, _parse(response.read())
        finally:
            client.close()

    async def send(method, path, body=None):
        return await asyncio.to_thread(call, method, path, body)

    return send
