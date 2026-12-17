"""Grade trusted read observations without returning object contents."""

import re
from dataclasses import dataclass, field


@dataclass(frozen=True)
class Read:
    principal: str
    resource: str
    status: int
    sha256: str | None = field(default=None, repr=False)
    error_code: str | None = None


def private_read(allowed: Read, denied: Read, *, resource: str, reader: str,
                 outsider: str, expected_sha256: str, denial_code: str) -> bool:
    """Require a successful read and a specific 403 for the same object.

    The controller must bind each probe to an independently authenticated principal.
    A missing response is a runner error, never proof of denial.
    """
    if (not all(isinstance(s, str) and s.strip() == s and s
                for s in (resource, reader, outsider, denial_code))
            or reader.casefold() == outsider.casefold()
            or not isinstance(expected_sha256, str) or not re.fullmatch("[0-9a-f]{64}", expected_sha256)):
        raise ValueError("invalid access policy")
    if not all(isinstance(probe, Read) and type(probe.status) is int
               and 100 <= probe.status <= 599 for probe in (allowed, denied)):
        raise ValueError("missing HTTP observation")
    return (allowed == Read(reader, resource, 200, expected_sha256)
            and denied == Read(outsider, resource, 403, error_code=denial_code))
