"""Offline checks for a trusted post-apply terraform show -json document."""

from collections import Counter


def convergence(plan: dict) -> dict:
    """Return counts only. Require explicit completion and at least one managed object."""
    if (not isinstance(plan, dict) or not isinstance(plan.get("format_version"), str)
            or not plan["format_version"].startswith("1.")
            or type(plan.get("complete")) is not bool or type(plan.get("errored")) is not bool):
        raise ValueError("missing Terraform plan metadata")
    if plan["errored"]:
        return {"verdict": "error"}
    deferred = plan.get("deferred_changes", [])
    resources = plan.get("resource_changes")
    outputs = plan.get("output_changes", {})
    drift = plan.get("resource_drift", [])
    if not isinstance(deferred, list) or not isinstance(outputs, dict) or not isinstance(drift, list):
        raise ValueError("invalid change collection")
    if not plan["complete"] or deferred:
        return {"verdict": "incomplete", "deferred": len(deferred)}
    if not isinstance(resources, list):
        raise ValueError("missing resource changes")
    counts = Counter()

    def actions(change):
        values = change.get("actions") if isinstance(change, dict) else None
        if not isinstance(values, list) or not values or not all(isinstance(v, str) for v in values):
            raise ValueError("missing actions")
        return values

    managed = 0
    for item in resources:
        if not isinstance(item, dict) or item.get("mode") not in ("managed", "data"):
            raise ValueError("unsupported resource evidence")
        managed += item["mode"] == "managed"
        change = item.get("change")
        ops = actions(change)
        if "delete" in ops and "create" in ops:
            counts["replacements"] += 1
        elif ops != ["no-op"] or change.get("importing") or item.get("previous_address"):
            counts["changes"] += 1
    if not managed:
        raise ValueError("no managed resource evidence")
    for value in outputs.values():
        if actions(value) != ["no-op"]:
            counts["outputs"] += 1
    if drift:
        counts["drift"] = len(drift)
    return {"verdict": "changed" if counts else "clean", **counts}
