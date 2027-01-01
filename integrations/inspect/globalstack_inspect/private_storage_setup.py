"""Gives a run of the task "repair a private storage deployment" its starting state. Standard library only."""

from __future__ import annotations

import hashlib
import json
from typing import Any, Awaitable, Callable

from .grader import GraderClient
from .preparation import reset_instance
from .private_storage import HUB_NETWORK, SHARED_GROUP, Fixture, expected, fault_plan, group_id, seed, template
from .private_storage_oracle import BLOB, BLOB_CONTENT, Baseline, access_target, repeated_ids
from .restore import restore_for_task

SNAPSHOT = "task-start"
SEED_ERROR = "NetcfgSubnetRangesOverlap"


def _require(condition: Any, message: str) -> None:
    if not condition:
        raise RuntimeError(message)


def _check_seed_error(answer: Any) -> None:
    properties = answer.get("properties") if isinstance(answer, dict) else None
    _require(isinstance(properties, dict), "the seed deployment gave no answer to read")
    codes = [detail.get("code") for detail in (properties.get("error") or {}).get("details") or []]
    _require(properties.get("provisioningState") == "Failed" and codes == [SEED_ERROR],
             f"the seed deployment ended {properties.get('provisioningState')} with {codes}, expected Failed with {SEED_ERROR}")


def _holds(stored: Any, sent: Any) -> bool:
    """True when `stored` has every value of `sent`. The emulator adds defaults of its own."""
    if isinstance(sent, dict):
        return isinstance(stored, dict) and all(key in stored and _holds(stored[key], value) for key, value in sent.items())
    if isinstance(sent, list):
        return isinstance(stored, list) and len(stored) == len(sent) and all(map(_holds, stored, sent))
    return json.dumps(stored) == json.dumps(sent)


def _check_baseline(fixture: Fixture, resources: list[dict[str, Any]]) -> None:
    """The baseline widens what the oracle allows, so it holds what the seed makes, in its final states, and nothing else."""
    want, requests = expected(fixture), seed(fixture)
    sent = {request["path"].split("?")[0]: request["body"] for request in requests[:-1]}
    sent |= {want["network"]["id"] + "/subnets/workload": {"properties": {"addressPrefix": fixture.workload}},
             want["resources"]["account"]: {"properties": template(fixture, fixture.defects)["resources"][0]["properties"]},
             want["resources"]["container"]: {"properties": want["container"]},
             want["resources"]["link"]: {"properties": {"registrationEnabled": False, "virtualNetwork": {
                 "id": f"{group_id(SHARED_GROUP)}/providers/Microsoft.Network/virtualNetworks/{HUB_NETWORK}"}}},
             want["resources"]["roleAssignment"]: {"properties": want["roleAssignment"]},
             **{each: {} for each in (want["resources"]["zone"], *want["alsoAllowed"], want["deployment"])}}
    sent = {key.lower(): body for key, body in sent.items()}
    found = {str(item.get("id")).lower(): item for item in resources}
    _require(not repeated_ids(resources), "the starting state names a resource more than once")
    _require(sent.keys() == found.keys(), f"the starting state is not the seeded one: {', '.join(sorted(sent.keys() ^ found.keys()))[:600]}")
    for key, body in sent.items():
        state = "Failed" if key == want["deployment"].lower() else "Succeeded"
        _require(_holds(found[key], {**body, "provisioningState": state}), f"{key} does not have the seeded values in state {state}")


async def prepare_run(client: GraderClient, fixture: Fixture, send: Callable[..., Awaitable[Any]]) -> Baseline:
    """Resets, seeds, saves and restores the instance, sets the fault plan, and returns what the oracle compares with.

    `send` is called with the method, path and body of each management request and returns the parsed answer. Raises when
    anything is not as the task needs it: the run is then an infrastructure failure and is not scored.
    """
    await reset_instance(client)
    requests = seed(fixture)
    for request in requests:
        await send(request["method"], request["path"], request["body"])
    _check_seed_error(await send("GET", requests[-1]["path"], None))
    await client.save_snapshot(SNAPSHOT)
    await restore_for_task(client, SNAPSHOT, {"resources"})
    resources = await client.resources()
    _check_baseline(fixture, resources)

    summary = await client.summary()
    activity = summary["activity"]
    _require(summary["lifecycle"] == "open", f"the instance is {summary['lifecycle']}")
    _require(activity["whenFull"] == "refuse", "a full activity log must refuse requests: set GLOBALSTACK_GRADER_ACTIVITY_FULL=refuse")
    _require(summary["features"]["agentAdmin"] is False, "the administrative routes are open to the agent: unset GLOBALSTACK_ALLOW_AGENT_ADMIN")
    # Before the agent starts, and never again: a repair that loses the blob must stay without it.
    stored = await client.prepare_private_storage({"version": 1, "chainId": activity["chainId"], **access_target(fixture)})
    _require(stored == {"version": 1, "blob": BLOB, "sha256": hashlib.sha256(BLOB_CONTENT).hexdigest()}, "the blob was not prepared as the task needs it")

    plan = fault_plan(fixture)
    await client.set_faults(plan)
    current = await client.faults()
    _require(current.get("seed") == plan["seed"] and current.get("rules") == [{**rule, "matches": 0, "hits": 0} for rule in plan["rules"]],
             "the fault plan was not read back as it was set, without hits")
    return Baseline(summary["startedAt"], activity["chainId"], resources)
