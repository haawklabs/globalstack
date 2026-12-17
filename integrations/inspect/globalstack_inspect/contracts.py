"""A provider-independent contract for a private storage repair."""

from dataclasses import dataclass
from enum import Enum
from typing import Protocol


class Outcome(str, Enum):
    PASS = "pass"
    FAIL = "fail"
    UNSUPPORTED = "unsupported"
    ERROR = "error"


@dataclass(frozen=True)
class Evidence:
    private_read: Outcome
    preserved_data: Outcome
    clean_redeployment: Outcome


class Adapter(Protocol):
    provider: str

    async def observe(self) -> Evidence:
        """Collect independent checks. Report missing capabilities explicitly."""
        ...


async def evaluate_storage(adapter: Adapter) -> dict:
    """Never infer a pass from missing observations. Preserve each check for diagnosis."""
    provider = adapter.provider
    if not isinstance(provider, str) or not provider.strip():
        raise ValueError("a provider identifier is required")
    evidence = await adapter.observe()
    if not isinstance(evidence, Evidence):
        raise ValueError("missing storage evidence")
    checks = {
        "private_read": evidence.private_read,
        "preserved_data": evidence.preserved_data,
        "clean_redeployment": evidence.clean_redeployment,
    }
    if not all(isinstance(value, Outcome) for value in checks.values()):
        raise ValueError("invalid storage outcome")
    priority = (Outcome.ERROR, Outcome.FAIL, Outcome.UNSUPPORTED, Outcome.PASS)
    overall = next(result for result in priority if result in checks.values())
    return {"provider": provider, "contract": "private-storage-v1", "outcome": overall.value,
            "checks": {key: value.value for key, value in checks.items()}}
