"""Gives a sample its starting state. No framework import, so it runs wherever the grader client does."""

from __future__ import annotations

from typing import Any, Awaitable, Callable

from .grader import GraderClient


def _require_whole(answer: dict[str, Any], what: str) -> None:
    if not answer.get("complete") or answer.get("interruptedRequests") or answer.get("warnings"):
        raise RuntimeError(f"emulator {what} was incomplete or interrupted existing work")


async def reset_instance(client: GraderClient) -> None:
    """Resets the instance and its fault plan. A reset that cut off requests is sent once more, and raises when that one did too."""
    # An open instance is not a clean one: the sample before may have ended without a score.
    answer = await client.reset(clear_faults=True)
    if answer.get("interruptedRequests"):
        # A request that sample left open was cut off, and may have acted while the reset ran.
        answer = await client.reset(clear_faults=True)
    _require_whole(answer, "reset")


async def prepare_instance(client: GraderClient, metadata: dict[str, Any], seed: Callable[..., Awaitable[Any]]) -> tuple[str, str]:
    """Resets the instance and its fault plan, applies `seed`, `snapshot` and `faults`, and returns `startedAt` and the chain ID.

    `seed` is called with the method, path and body of each management request. The state is saved as the snapshot after
    the seed and restored from it. The instance must have no other sample running.
    """
    await reset_instance(client)
    for request in metadata.get("seed") or []:
        await seed(request["method"], request["path"], request.get("body"))
    if metadata.get("snapshot"):
        await client.save_snapshot(metadata["snapshot"])
        _require_whole(await client.restore_snapshot(metadata["snapshot"]), "restore")
    if metadata.get("faults"):
        await client.set_faults(metadata["faults"])
    summary = await client.summary()
    return summary["startedAt"], summary["activity"]["chainId"]
