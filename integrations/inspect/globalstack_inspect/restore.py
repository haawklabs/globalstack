"""State requirements for an exclusive, idle training worker."""

from .grader import GraderClient

# A deliberately small subset of the state document. Extend after round-trip tests.
SUPPORTED = frozenset({"search-indexes", "resources", "blob", "queue", "table", "key-vault", "app-configuration"})


async def restore_for_task(client: GraderClient, name: str, required: set[str]) -> dict:
    """Reject unsupported state before mutation. Discard the worker on failed restore."""
    if not isinstance(required, (set, frozenset)) or not required or not required <= SUPPORTED:
        raise ValueError("task requires a fresh environment or additional setup")
    result = await client.restore_snapshot(name)
    if (not isinstance(result, dict) or result.get("restored") != name or result.get("complete") is not True
            or ("search-indexes" in required and (not isinstance(result.get("captured"), list)
                or "search-indexes" not in result["captured"]))
            or result.get("notReset") != [] or result.get("warnings") != []
            or type(result.get("interruptedRequests")) is not int or result["interruptedRequests"] != 0
            or not isinstance(result.get("notCaptured"), list)
            or any(not isinstance(item, str) or not item.strip() for item in result["notCaptured"])):
        raise RuntimeError("unverified restore, discard this worker")
    return result
