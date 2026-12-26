"""State requirements for an exclusive, idle training worker."""

from .grader import GraderClient

# A deliberately small subset of the state document. Extend after round-trip tests.
EXPLICIT = frozenset({
    "search-indexes", "digital-twins-graph", "log-analytics-tables", "application-insights",
    "metric-history", "event-grid-history", "deployment-recovery",
})
SUPPORTED = EXPLICIT | frozenset({"resources", "blob", "queue", "table", "key-vault", "app-configuration"})


class InterruptedWork(RuntimeError):
    """The restore is whole, but it cut off requests of someone who was still writing. `receipt` is its answer."""

    def __init__(self, receipt: dict):
        super().__init__("unverified restore, discard this worker")
        self.receipt = receipt


async def restore_for_task(client: GraderClient, name: str, required: set[str], replay: bool = False) -> dict:
    """Reject unsupported state before mutation. Discard the worker on failed restore.

    With `replay` the instance stays closed to requests without the `replayKey` of the receipt.
    """
    if not isinstance(required, (set, frozenset)) or not required or not required <= SUPPORTED:
        raise ValueError("task requires a fresh environment or additional setup")
    result = await (client.restore_snapshot(name, replay=True) if replay else client.restore_snapshot(name))
    explicit = required & EXPLICIT
    if explicit:
        captured = result.get("captured") if isinstance(result, dict) else None
        if (not isinstance(captured, list) or any(not isinstance(x, str) or not x.strip() for x in captured)
                or len(set(captured)) != len(captured) or not explicit.issubset(captured)):
            raise RuntimeError("unverified snapshot coverage, discard this worker")
    if (not isinstance(result, dict) or result.get("restored") != name or result.get("complete") is not True
            or result.get("notReset") != [] or result.get("warnings") != []
            or type(result.get("interruptedRequests")) is not int or result["interruptedRequests"] < 0
            or not isinstance(result.get("notCaptured"), list)
            or any(not isinstance(item, str) or not item.strip() for item in result["notCaptured"])):
        raise RuntimeError("unverified restore, discard this worker")
    # An emulator that does not know the option ignores it and opens to everyone.
    if replay and not (isinstance(result.get("replayKey"), str) and result["replayKey"]):
        raise RuntimeError("the emulator did not keep others out of the restored instance")
    if result["interruptedRequests"]:
        raise InterruptedWork(result)
    return result
