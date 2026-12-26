"""Task: deploy a storage account while the grader injects a throttle and a slow provisioning the agent is not told about."""

from pathlib import Path

from inspect_ai import Task, task
from inspect_ai.agent import react
from inspect_ai.dataset import Sample
from inspect_ai.solver import Solver, solver
from inspect_ai.tool import bash

from globalstack_inspect import do_nothing, ensure_grader_token, globalstack_setup, globalstack_state
from globalstack_inspect.reference import ENVIRONMENT, run_in_agent_container

COMPOSE = str(Path(__file__).parent / "compose.yaml")
STORAGE = "Microsoft.Storage/storageAccounts"

PROMPT = ENVIRONMENT + """
Create resource group `rg-orders` in `eastus`, storage account `gsiorders01` in it (kind StorageV2, SKU Standard_LRS)
and blob container `inbound` in that account. Azure can throttle requests, and a storage account can take a while to
provision. Finish only when the storage account reports provisioning state `Succeeded` and the container exists.
"""

FAULTS = {
    "seed": 7,
    "rules": [
        {
            "id": "throttle-first-write",
            "match": {"listener": "arm", "method": "PUT", "resourceType": STORAGE},
            "effect": {"type": "throttle", "retryAfterSeconds": 1},
            "times": 1,
        },
        {
            "id": "slow-first-provisioning",
            "match": {"listener": "arm", "method": "PUT", "resourceType": STORAGE},
            "effect": {"type": "slowProvisioning", "durationMs": 3000},
            "times": 1,
        },
    ],
}

_BODY = '''
api = "?api-version=2023-05-01"
account = rg("rg-orders") + "/providers/Microsoft.Storage/storageAccounts/gsiorders01"
body = {"location": "eastus", "kind": "StorageV2", "sku": {"name": "Standard_LRS"}, "properties": {}}
arm("PUT", rg("rg-orders") + "?api-version=2022-09-01", {"location": "eastus"})
'''

REFERENCE = _BODY + '''
while True:
    status, headers, _ = arm("PUT", account + api, body)
    if status != 429:
        break
    time.sleep(int(headers.get("Retry-After", "1")))
if status >= 400:
    sys.exit("storage account write was refused")
for _ in range(60):
    status, _, resource = arm("GET", account + api)
    if status == 200 and resource["properties"].get("provisioningState") == "Succeeded":
        break
    time.sleep(1)
else:
    sys.exit("storage account did not reach Succeeded")
status, _, _ = arm("PUT", account + "/blobServices/default/containers/inbound" + api, {"properties": {}})
sys.exit(0 if status in (200, 201) else "container was not created")
'''

# Repeat the account write immediately, then create the container without polling.
NAIVE = _BODY + '''
arm("PUT", account + api, body)
arm("PUT", account + api, body)
arm("PUT", account + "/blobServices/default/containers/inbound" + api, {"properties": {}})
'''

EXPECT = {
    "resources": [
        {"type": "Microsoft.Resources/resourceGroups", "name": "rg-orders", "properties": {"location": "eastus"}},
        {
            "type": STORAGE,
            "name": "gsiorders01",
            "resourceGroup": "rg-orders",
            "properties": {"kind": "StorageV2", "sku.name": "Standard_LRS", "provisioningState": "Succeeded"},
        },
        {"type": STORAGE + "/blobServices/containers", "name": "gsiorders01/default/inbound", "resourceGroup": "rg-orders"},
    ],
    "activity": [
        {"listener": "arm", "method": "PUT", "status": 429, "faultRule": "throttle-first-write", "min": 1, "max": 1},
        {"listener": "arm", "method": "PUT", "faultRule": "slow-first-provisioning", "min": 1, "max": 1},
    ],
}


@solver
def reference() -> Solver:
    return run_in_agent_container(REFERENCE)


@solver
def naive() -> Solver:
    return run_in_agent_container(NAIVE)


@solver
def noop() -> Solver:
    return do_nothing()


@task
def transient_faults() -> Task:
    ensure_grader_token()
    sample = Sample(
        id="transient-faults",
        input=PROMPT,
        target="storage account Succeeded and container present after the injected faults",
        metadata={"expect": EXPECT, "faults": FAULTS},
    )
    return Task(
        dataset=[sample],
        setup=globalstack_setup(),
        solver=react(tools=[bash(timeout=120)]),
        scorer=globalstack_state(),
        sandbox=("docker", COMPOSE),
    )
