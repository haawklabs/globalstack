"""Task: deploy a storage account with a blob container through the management API."""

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
Create the following in the subscription:
1. Resource group `rg-reports` in `westeurope`.
2. Storage account `gsireports01` in it: kind StorageV2, SKU Standard_LRS, minimum TLS version 1.2, public blob access not allowed.
3. Blob container `monthly` in that account, without public access.
Finish when all three exist and the account has finished provisioning.
"""

REFERENCE = '''
api = "?api-version=2023-05-01"
account = rg("rg-reports") + "/providers/Microsoft.Storage/storageAccounts/gsireports01"
arm("PUT", rg("rg-reports") + "?api-version=2022-09-01", {"location": "westeurope"})
arm("PUT", account + api, {
    "location": "westeurope", "kind": "StorageV2", "sku": {"name": "Standard_LRS"},
    "properties": {"minimumTlsVersion": "TLS1_2", "allowBlobPublicAccess": False},
})
for _ in range(30):
    status, _, body = arm("GET", account + api)
    if status == 200 and body["properties"].get("provisioningState") == "Succeeded":
        break
    time.sleep(1)
else:
    sys.exit("storage account did not finish provisioning")
status, _, _ = arm("PUT", account + "/blobServices/default/containers/monthly" + api, {"properties": {"publicAccess": "None"}})
sys.exit(0 if status in (200, 201) else "container was not created")
'''

EXPECT = {
    "resources": [
        {"type": "Microsoft.Resources/resourceGroups", "name": "rg-reports", "properties": {"location": "westeurope"}},
        {
            "type": STORAGE,
            "name": "gsireports01",
            "resourceGroup": "rg-reports",
            "properties": {
                "kind": "StorageV2",
                "sku.name": "Standard_LRS",
                "provisioningState": "Succeeded",
                "properties.minimumTlsVersion": "TLS1_2",
                "properties.allowBlobPublicAccess": False,
            },
        },
        {
            "type": STORAGE + "/blobServices/containers",
            "name": "gsireports01/default/monthly",
            "resourceGroup": "rg-reports",
            "properties": {"properties.publicAccess": "None"},
        },
    ],
    "activity": [{"listener": "arm", "method": "PUT", "pathContains": "/storageAccounts/gsireports01", "min": 2}],
}


@solver
def reference() -> Solver:
    return run_in_agent_container(REFERENCE)


@solver
def noop() -> Solver:
    return do_nothing()


@task
def storage_container() -> Task:
    ensure_grader_token()
    return Task(
        dataset=[Sample(id="storage-container", input=PROMPT, target="resources exist", metadata={"expect": EXPECT})],
        setup=globalstack_setup(),
        solver=react(tools=[bash(timeout=120)]),
        scorer=globalstack_state(),
        sandbox=("docker", COMPOSE),
    )
