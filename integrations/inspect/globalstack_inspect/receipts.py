"""Offline integrity checks. The runner must authenticate the source separately."""
import hashlib
import json
import re
from email.utils import parsedate_to_datetime


def verify_writes(plan, digest, receipts):
    """Require one dated PUT per frozen request, with opaque request IDs."""
    if hashlib.sha256(plan).hexdigest() != digest:
        raise ValueError("plan changed")
    pending = {}
    for case in json.loads(plan):
        name = case["id"]
        if not isinstance(name, str) or not name or name in pending:
            raise ValueError("invalid case")
        body = json.dumps(case["body"], sort_keys=True, separators=(",", ":"), allow_nan=False)
        pending[name] = hashlib.sha256(body.encode()).hexdigest()
    if not pending:
        raise ValueError("empty cohort")
    ids = set()
    for row in receipts:
        name, identity = row["case"], row["id_sha256"]
        date = parsedate_to_datetime(row["date"])
        if (date.tzinfo is None or row["method"] != "PUT" or identity in ids
                or name not in pending or pending.pop(name) != row["request_sha256"]
                or type(row["status"]) is not int or not 200 <= row["status"] <= 599
                or not all(isinstance(h, str) and re.fullmatch("[0-9a-f]{64}", h)
                           for h in (identity, row["response_sha256"]))):
            raise ValueError("invalid write receipt")
        ids.add(identity)
    if pending:
        raise ValueError("missing writes")
    return len(ids)
