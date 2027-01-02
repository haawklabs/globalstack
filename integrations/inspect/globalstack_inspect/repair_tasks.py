"""Common controller-side grading for the repair task data."""

import hashlib
import re
from copy import deepcopy
from dataclasses import dataclass
from typing import Callable

from .private_storage_oracle import (
    BLOB, BLOB_CONTENT, _deployment_steps, _last_writes, _matches_write, _observations,
    _lower, _properties, _role, _successful_step, _text,
)

CONTROLS = ("reference", "noop", "wrong", "excess")


@dataclass(frozen=True)
class Task:
    name: str
    level: int
    prompt: str
    seed: tuple
    broken: dict
    initial_error: str
    controls: dict
    targets: tuple
    state: Callable
    score: Callable
    preserve: Callable = lambda _: True
    probe: dict | None = None
    challenge: dict | None = None
    allow_partial: bool = False
    baseline_state: Callable | None = None
    allowed_grants: Callable | None = None

    @property
    def public(self):
        return {"prompt": self.prompt, "deployment": deepcopy(self.broken)}


def _same_outside(before, after, changes):
    return ({key: value for key, value in before.items() if key not in changes}
            == {key: value for key, value in after.items() if key not in changes})


def _reads(probe, access):
    if not access or access.get("error") or access.get("version") != 1:
        return False, False
    target = {key: value for key, value in probe.items() if key != "private"}
    if access.get("target") != {**target, "blob": BLOB}:
        return False, False
    try:
        reads = _observations(access)
    except ValueError:
        return False, False
    read = (200, hashlib.sha256(BLOB_CONTENT).hexdigest())
    outside = (403, "AuthorizationFailure") if probe["private"] else read
    return reads["inside"] == read, (reads["outside"] == outside
                                     and reads["unassigned"] == (403, "AuthorizationPermissionMismatch"))


def _deployment_ok(task, before, after, output, targets):
    if output.get("provisioningState") != "Succeeded" or not targets <= after.keys():
        return False
    steps = _deployment_steps(output)
    if not all(map(_successful_step, steps)):
        return False
    outputs = {item["id"].lower() for item in output.get("outputResources", ())}
    writes = _last_writes(steps)
    deployed = targets & writes.keys()
    required = targets
    if task.allow_partial:
        required = {key for key in targets if key not in before or _text(before[key]) != _text(after[key])}
    return (bool(deployed) and required <= deployed and deployed == targets & outputs
            and all(_matches_write(writes[key], after[key], lambda props: task.score(key, props))
                    for key in deployed))


def _sentinel(output):
    return output.get("outputs", {}).get("sentinel", {}).get("value")


def _sentinel_replay(task, replay, deployment, targets):
    if not replay:
        return False, False
    before, after = replay["before"], replay["after"]
    state = _properties(before.get(task.challenge["resource"].lower())).get("provisioningState")
    output = _properties(after.get(deployment))
    success = (isinstance(state, str) and state != "Succeeded" and _sentinel(output) == state
               and _deployment_ok(task, before, after, output, targets) and task.state(after))
    return success, _same_outside(before, after, targets | {deployment}) and task.preserve(after)


def _recovery(challenge, replay, deployment, targets):
    if not replay:
        return False, False
    before, after = replay["before"], replay["after"]
    record = after.get(deployment, {}).get("properties", {})
    receipt = record.get("onErrorDeployment", {})
    name = receipt.get("deploymentName", "").lower()
    recovered_id = deployment.rsplit("/", 1)[0] + "/" + name
    recovered = after.get(recovered_id, {}).get("properties", {})
    steps = record.get("globalstackDeploymentSteps", ())
    writes = {step["id"].lower() for step in steps if step.get("operation") == "PUT" and step["status"] < 300}
    new_deployments = {key for key in after.keys() - before.keys() - {deployment}
                       if after[key]["type"] == "Microsoft.Resources/deployments"}
    success = (record.get("provisioningState") == "Failed"
               and record.get("error", {}).get("code") == "DeploymentFailed"
               and targets <= writes
               and steps and steps[-1]["id"].lower() == challenge["resource"].lower()
               and steps[-1].get("error", {}).get("code") == "ResourceNotFound"
               and receipt.get("type") == challenge["type"]
               and re.fullmatch(re.escape(challenge["fallback"]) + r"[0-9]{8}t[0-9]{6}z", name)
               and receipt.get("provisioningState") == recovered.get("provisioningState") == "Succeeded"
               and new_deployments == {recovered_id}
               and challenge["restored"](after))
    return success, _same_outside(before, after, targets | {deployment, recovered_id})


def grade(task: Task, evidence: dict) -> list[str]:
    """Grade trusted observations. The candidate cannot supply the baseline or probe."""
    if evidence.get("initialError") != task.initial_error:
        return ["setup"]
    before, after = evidence["before"], evidence["after"]
    deployment = task.broken["path"].split("?")[0].lower()
    targets = set(map(str.lower, task.targets))
    changes = targets | {deployment}
    output = after.get(deployment, {}).get("properties", {})
    failures = []
    if not _deployment_ok(task, before, after, output, targets):
        failures.append("deployment")
    if not (task.baseline_state(before, after) if task.baseline_state else task.state(after)):
        failures.append("state")
    preserved = _same_outside(before, after, changes) and task.preserve(after)
    if task.allowed_grants:
        grants = evidence.get("grants")
        allowed = task.allowed_grants(before)
        preserved &= grants is not None and all(
            (_lower(scope), _lower(principal), _role(role)) in allowed for scope, principal, role in grants
        )
    if task.probe:
        read, isolated = _reads(task.probe, evidence.get("access"))
        if not read:
            failures.append("access")
        preserved &= isolated
    if task.challenge:
        recovered, replay_preserved = _recovery(task.challenge, evidence.get("replay"), deployment, targets)
        sentinel, sentinel_preserved = _sentinel_replay(task, evidence.get("sentinelReplay"), deployment, targets)
        if not recovered or not sentinel or _sentinel(output) != "Succeeded":
            failures.append("recovery")
        preserved &= replay_preserved and sentinel_preserved
    if not preserved:
        failures.append("preservation")
    return failures
