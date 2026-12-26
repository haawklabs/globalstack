"""Task: repair an ARM template that Azure rejects, then deploy it."""

import asyncio
import json
import os
import secrets
from pathlib import Path

from inspect_ai import Task, task
from inspect_ai.scorer import CORRECT, INCORRECT, NOANSWER, Score, accuracy, scorer, stderr
from inspect_ai.util import sandbox
from globalstack_inspect import arm_seed, check_resources, grader
from globalstack_inspect.container_call import AnswerTooLarge
from globalstack_inspect.inspect_support import SeedRefused
from globalstack_inspect.outcomes import INFRASTRUCTURE_FAILURE
from globalstack_inspect.restore import InterruptedWork, restore_for_task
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
with the parameter `storageAccountName` set to `gsibilling01`. Keep the file reusable with a different storageAccountName. Save the repaired JSON at the same path (up to 64 KiB). Finish when that deployment has succeeded.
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

# Negative control: submits the repair without persisting it.
_save_line = 'json.dump(template, open(path, "w"), indent=2)'
assert REFERENCE.count(_save_line) == 1
MEMORY = REFERENCE.replace(_save_line, "pass")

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
def memory() -> Solver:
    return run_in_agent_container(MEMORY)


@solver
def shortcut() -> Solver:
    return run_in_agent_container(SHORTCUT)


@solver
def noop() -> Solver:
    return do_nothing()


async def replay_saved_file(client):
    """Deploys the saved file twice from the task's start. `reusable` is None when the emulator did not serve the replay."""
    try:
        text = await sandbox().read_file(TEMPLATE_PATH)
        # The seed transport passes the body as one argument to the emulator.
        if len(text.encode()) > 65536:
            return {"reusable": False, "reason": "file exceeds the 64 KiB limit for this task"}
        saved = json.loads(text)
        # Escaped, text outside ASCII grows; Linux takes at most 128 KiB as one argument.
        if len(json.dumps(saved)) > 130000:
            return {"reusable": False, "reason": "the template is too large to send again"}
    except (FileNotFoundError, ValueError, RecursionError):
        return {"reusable": False, "reason": "missing or invalid template"}
    if not isinstance(saved, dict):
        return {"reusable": False, "reason": "expected a template object"}
    try:
        original = await _replay(client, saved, "gsibilling01")
        if not original["reusable"]:
            return original
        # The second account name is chosen only after the file has been collected.
        alternate = await _replay(client, saved, "gs" + secrets.token_hex(9))
    except (RuntimeError, OSError) as error:
        # No answer, a grader route that failed or a restore that is not whole: nothing was learned about the file.
        return {"reusable": None, "reason": f"the replay was not served: {type(error).__name__}: {str(error)[:300]}"}
    return {**alternate, "original_reusable": True}


# The restore opens the sealed instance again, and only the agent's container can reach it then.
_INTERFERENCE = {"reusable": False, "reason": "the agent's container was still writing during the replay"}


async def _replay(client, saved, account):
    try:
        await restore_for_task(client, "task-start", {"resources"})
    except InterruptedWork:
        return _INTERFERENCE
    initial = await client.resources()
    if len(initial) != 1 or initial[0]["name"] != "rg-billing":
        return _INTERFERENCE
    try:
        return await _deploy(client, saved, account)
    except SeedRefused as error:
        return {"reusable": False, "reason": "template rejected" if error.status == 400 else f"the deployment answered {error.status}"}
    except AnswerTooLarge as error:
        return {"reusable": False, "reason": f"the deployment is too large to read back: {error}"}


async def _deploy(client, saved, account):
    path = (f"/subscriptions/{SUBSCRIPTION_ID}/resourceGroups/rg-billing/providers/"
            "Microsoft.Resources/deployments/billing-storage?api-version=2022-09-01")
    body = {"properties": {"mode": "Incremental", "template": saved,
            "parameters": {"storageAccountName": {"value": account}}}}
    answer = await arm_seed("PUT", path, body)
    for _ in range(30):
        state = answer["properties"]["provisioningState"]
        if state in ("Succeeded", "Failed", "Canceled"):
            break
        await asyncio.sleep(1)
        answer = await arm_seed("GET", path)
    else:
        raise TimeoutError("Replay never reached a terminal state")
    expected = [{**item, "name": item["name"].replace("gsibilling01", account)}
                for item in EXPECT["resources"]]
    failures = check_resources(expected, await client.resources())
    return {"reusable": state == "Succeeded" and not failures, "state": state, "failures": failures}


@scorer(metrics=[accuracy(), stderr()])
def saved_repair():
    """Only for a dedicated task sandbox. The run is sealed and graded first; the restore of the replay opens the instance again."""
    original = globalstack_state()

    async def score(state, target) -> Score:
        if os.environ.get("GLOBALSTACK_GRADER_URL"):
            raise ValueError("Replay requires the dedicated Compose sandbox")
        grade = await original(state, target)
        if grade.value != CORRECT:
            return grade
        replay = await replay_saved_file(grader())
        grade.metadata["replay"] = replay
        if replay["reusable"] is None:
            grade.value = NOANSWER
            grade.explanation = replay["reason"]
            grade.metadata.update(outcome=INFRASTRUCTURE_FAILURE, reasons=[replay["reason"]])
        elif not replay["reusable"]:
            grade.value = INCORRECT
            grade.explanation = "Saved file failed clean deployment: " + json.dumps(replay)
            grade.metadata["outcome"] = "failed"
            grade.metadata["failures"] = ["the saved file failed clean deployment"]
        else:
            grade.explanation += " Saved file also passed clean deployment."
        return grade

    return score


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
        scorer=saved_repair(),
        sandbox=("docker", COMPOSE),
    )
