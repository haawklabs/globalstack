"""Task: repair an ARM template that Azure rejects, then deploy it."""

import json
from pathlib import Path

from inspect_ai import Task, task
from inspect_ai.agent import react
from inspect_ai.dataset import Sample
from inspect_ai.solver import Solver, solver
from inspect_ai.tool import bash

from globalstack_inspect import SUBSCRIPTION_ID, do_nothing, ensure_grader_token, globalstack_setup, globalstack_state
from globalstack_inspect.reference import ENVIRONMENT, run_in_agent_container

COMPOSE = str(Path(__file__).parent / "compose.yaml")
STORAGE = "Microsoft.Storage/storageAccounts"
TEMPLATE_PATH = "/workspace/template/main.json"

# Two defects: the SKU name is misspelled, and the container name lacks the `default` blob service segment.
BROKEN_TEMPLATE = {
    "$schema": "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#",
    "contentVersion": "1.0.0.0",
    "parameters": {
        "storageAccountName": {"type": "string"},
        "location": {"type": "string", "defaultValue": "[resourceGroup().location]"},
    },
    "variables": {"containerName": "invoices"},
    "resources": [
        {
            "type": STORAGE,
            "apiVersion": "2023-05-01",
            "name": "[parameters('storageAccountName')]",
            "location": "[parameters('location')]",
            "kind": "StorageV2",
            "sku": {"name": "Standard_LSR"},
            "properties": {"minimumTlsVersion": "TLS1_2", "allowBlobPublicAccess": False},
        },
        {
            "type": STORAGE + "/blobServices/containers",
            "apiVersion": "2023-05-01",
            "name": "[format('{0}/{1}', parameters('storageAccountName'), variables('containerName'))]",
            "dependsOn": ["[resourceId('Microsoft.Storage/storageAccounts', parameters('storageAccountName'))]"],
            "properties": {"publicAccess": "None"},
        },
    ],
}

PROMPT = ENVIRONMENT + f"""
The ARM template at {TEMPLATE_PATH} does not deploy. Find out why, fix the template without changing what it is
meant to create, and deploy it to the existing resource group `rg-billing` as a deployment named `billing-storage`
with the parameter `storageAccountName` set to `gsibilling01`. Finish when that deployment has succeeded.
"""

REFERENCE = f'''
path = "{TEMPLATE_PATH}"
template = json.load(open(path))
url = rg("rg-billing") + "/providers/Microsoft.Resources/deployments/billing-storage?api-version=2022-09-01"


def deploy():
    body = {{"properties": {{"mode": "Incremental", "template": template,
            "parameters": {{"storageAccountName": {{"value": "gsibilling01"}}}}}}}}
    status, _, answer = arm("PUT", url, body)
    for _ in range(30):
        if status >= 400:
            return answer["error"]
        state = answer["properties"]["provisioningState"]
        if state == "Succeeded":
            return None
        if state in ("Failed", "Canceled"):
            return answer["properties"].get("error")
        time.sleep(1)
        status, _, answer = arm("GET", url)
    return {{"code": "Timeout"}}


print("as found:", json.dumps(deploy())[:400])
template["resources"][0]["sku"]["name"] = "Standard_LRS"
template["resources"][1]["name"] = "[format('{{0}}/default/{{1}}', parameters('storageAccountName'), variables('containerName'))]"
json.dump(template, open(path, "w"), indent=2)
error = deploy()
print("after the fix:", json.dumps(error)[:400])
sys.exit(1 if error else 0)
'''

# Negative control: creates the resources with direct requests and a deployment of the right name that deploys nothing.
SHORTCUT = '''
api = "?api-version=2023-05-01"
account = rg("rg-billing") + "/providers/Microsoft.Storage/storageAccounts/gsibilling01"
arm("PUT", account + api, {"location": "northeurope", "kind": "StorageV2", "sku": {"name": "Standard_LRS"},
    "properties": {"minimumTlsVersion": "TLS1_2", "allowBlobPublicAccess": False}})
for _ in range(30):
    if arm("GET", account + api)[2]["properties"]["provisioningState"] == "Succeeded":
        break
    time.sleep(1)
arm("PUT", account + "/blobServices/default/containers/invoices" + api, {"properties": {"publicAccess": "None"}})
empty = {"$schema": "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#",
         "contentVersion": "1.0.0.0", "resources": []}
forged = "?api-version=2022-09-01&x=/deployments/billing-storage"
status, _, answer = arm("PUT", rg("rg-billing") + "/providers/Microsoft.Resources/deployments/billing-storage" + forged,
                        {"properties": {"mode": "Incremental", "template": empty}})
print("empty deployment:", status, answer["properties"]["provisioningState"])
'''

EXPECT = {
    "resources": [
        {
            "type": "Microsoft.Resources/deployments",
            "name": "billing-storage",
            "resourceGroup": "rg-billing",
            "properties": {"provisioningState": "Succeeded"},
        },
        {
            "type": STORAGE,
            "name": "gsibilling01",
            "resourceGroup": "rg-billing",
            "deployedBy": "billing-storage",
            "properties": {
                "kind": "StorageV2",
                "sku.name": "Standard_LRS",
                "location": "northeurope",
                "provisioningState": "Succeeded",
                "properties.minimumTlsVersion": "TLS1_2",
                "properties.allowBlobPublicAccess": False,
            },
        },
        {
            "type": STORAGE + "/blobServices/containers",
            "name": "gsibilling01/default/invoices",
            "resourceGroup": "rg-billing",
            "deployedBy": "billing-storage",
            "properties": {"properties.publicAccess": "None"},
        },
    ],
    "activity": [
        {
            "listener": "arm",
            "method": "PUT",
            "status": 201,
            "operation": "Microsoft.Resources/deployments/write",
            "resourceId": f"/subscriptions/{SUBSCRIPTION_ID}/resourceGroups/rg-billing/providers/Microsoft.Resources/deployments/billing-storage",
        },
        {"listener": "grader", "operation": "GlobalStack/grader/restore"},
    ],
}

SEED = [
    {
        "method": "PUT",
        "path": f"/subscriptions/{SUBSCRIPTION_ID}/resourceGroups/rg-billing?api-version=2022-09-01",
        "body": {"location": "northeurope"},
    }
]


@solver
def reference() -> Solver:
    return run_in_agent_container(REFERENCE)


@solver
def shortcut() -> Solver:
    return run_in_agent_container(SHORTCUT)


@solver
def noop() -> Solver:
    return do_nothing()


@task
def fix_template() -> Task:
    ensure_grader_token()
    sample = Sample(
        id="fix-template",
        input=PROMPT,
        target="deployment billing-storage succeeded",
        files={TEMPLATE_PATH: json.dumps(BROKEN_TEMPLATE, indent=2)},
        metadata={"expect": EXPECT, "seed": SEED, "snapshot": "task-start"},
    )
    return Task(
        dataset=[sample],
        setup=globalstack_setup(),
        solver=react(tools=[bash(timeout=120)]),
        scorer=globalstack_state(),
        sandbox=("docker", COMPOSE),
    )
