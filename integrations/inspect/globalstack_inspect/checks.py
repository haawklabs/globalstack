"""Comparisons of what the grader interface returned with what a sample expects. Standard library only."""

from __future__ import annotations

import json
import re
from typing import Any

SUBSCRIPTION_ID = "00000000-0000-0000-0000-000000000000"


def _lookup(value: Any, dotted: str) -> Any:
    for part in dotted.split("."):
        if not isinstance(value, dict) or part not in value:
            return None
        value = value[part]
    return value


def _id_segment(resource_id: Any, after: str) -> str | None:
    parts = resource_id.split("/") if isinstance(resource_id, str) else []
    lowered = [part.lower() for part in parts]
    return parts[lowered.index(after) + 1] if after in lowered[:-1] else None


def _same(left: Any, right: Any) -> bool:
    return isinstance(left, str) and isinstance(right, str) and left.lower() == right.lower()


def _deployed_by(item: dict[str, Any], deployment: str, stored: list[dict[str, Any]]) -> bool:
    """True when a succeeded deployment of that name in the resource's group lists the resource as its output."""
    for candidate in stored:
        if (
            _same(candidate.get("type"), "Microsoft.Resources/deployments")
            and _same(candidate.get("name"), deployment)
            and _same(_id_segment(candidate.get("id"), "subscriptions"), _id_segment(item.get("id"), "subscriptions"))
            and _same(_id_segment(candidate.get("id"), "resourcegroups"), _id_segment(item.get("id"), "resourcegroups"))
            and candidate.get("provisioningState") == "Succeeded"
        ):
            outputs = _lookup(candidate, "properties.outputResources")
            if isinstance(outputs, list) and any(isinstance(o, dict) and _same(o.get("id"), item.get("id")) for o in outputs):
                return True
    return False


def check_resources(expected: list[dict[str, Any]], stored: list[dict[str, Any]], subscription: str = SUBSCRIPTION_ID) -> list[str]:
    """Returns one line per expectation that the stored resources do not meet."""
    failures = []
    for want in expected:
        label = f"{want['type']} {want['name']}"
        found = [
            item
            for item in stored
            if _same(item.get("type"), want["type"])
            and _same(item.get("name"), want["name"])
            and _same(_id_segment(item.get("id"), "subscriptions"), want.get("subscription", subscription))
            and ("resourceGroup" not in want or _same(_id_segment(item.get("id"), "resourcegroups"), want["resourceGroup"]))
        ]
        if want.get("absent"):
            if found:
                failures.append(f"{label} exists but must not")
            continue
        if not found:
            failures.append(f"{label} not found")
            continue
        if len(found) > 1:
            failures.append(f"{label} matches {len(found)} resources; give its resource group")
            continue
        for path, value in want.get("properties", {}).items():
            actual = _lookup(found[0], path)
            if actual != value or type(actual) is not type(value):
                failures.append(f"{label}: {path} is {json.dumps(actual)}, expected {json.dumps(value)}")
        if "deployedBy" in want and not _deployed_by(found[0], want["deployedBy"], stored):
            failures.append(f"{label} is not an output resource of a succeeded deployment named {want['deployedBy']}")
    return failures


def check_activity(expected: list[dict[str, Any]], entries: list[dict[str, Any]]) -> list[str]:
    failures = []
    for want in expected:
        def matches(entry: dict[str, Any]) -> bool:
            # The query string is the caller's to choose, so only the path before it is searched.
            path = re.split("[?#]", str(entry.get("path") or ""), maxsplit=1)[0]
            return (
                ("listener" not in want or entry.get("listener") == want["listener"])
                and ("method" not in want or entry.get("method") == want["method"])
                and ("status" not in want or entry.get("status") == want["status"])
                and ("operation" not in want or _same(entry.get("operation"), want["operation"]))
                and ("resourceId" not in want or _same(entry.get("resourceId"), want["resourceId"]))
                and ("pathContains" not in want or want["pathContains"].lower() in path.lower())
                and ("faultRule" not in want or any(f.get("rule") == want["faultRule"] for f in entry.get("faults") or []))
            )

        count = sum(1 for entry in entries if matches(entry))
        criteria = {key: value for key, value in want.items() if key not in ("min", "max")}
        if count < want.get("min", 1):
            failures.append(f"activity: {count} entries match {json.dumps(criteria)}, expected at least {want.get('min', 1)}")
        if "max" in want and count > want["max"]:
            failures.append(f"activity: {count} entries match {json.dumps(criteria)}, expected at most {want['max']}")
    return failures
