"""Task: repair an ARM template that Azure rejects, then deploy it."""

import asyncio
import json
import os
import secrets
from pathlib import Path

from inspect_ai import Task, task
from inspect_ai.scorer import CORRECT, INCORRECT, NOANSWER, Score, accuracy, scorer, stderr
from inspect_ai.util import sandbox
from globalstack_inspect import GraderError, arm_seed, check_resources, grader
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
        if not isinstance(saved, dict):
            return {"reusable": False, "reason": "expected a template object"}
        if _deeper_than(saved, MAX_TEMPLATE_DEPTH):
            return {"reusable": False, "reason": f"the template is nested deeper than {MAX_TEMPLATE_DEPTH} levels"}
        # Escaped, text outside ASCII grows; Linux takes at most 128 KiB as one argument.
        if len(json.dumps(saved)) > 130000:
            return {"reusable": False, "reason": "the template is too large to send again"}
    except (FileNotFoundError, ValueError, RecursionError):
        return {"reusable": False, "reason": "missing or invalid template"}
    clock = asyncio.get_running_loop().time
    deadline = clock() + REPLAY_SECONDS
    current = {}
    try:
        return await _within(REPLAY_SECONDS - ANSWER_SECONDS, _replay_twice(client, saved, current))
    except RecursionError:
        return {"reusable": False, "reason": "the template or what it deployed is nested too deeply"}
    except (RuntimeError, OSError, asyncio.TimeoutError) as error:
        expired = clock() >= deadline - ANSWER_SECONDS
        reason = f"{type(error).__name__}: {str(error)[:300]}"
        # Only a deployment the emulator received and outlived counts against the file, not a lost or slow read of the grader.
        if current.get("deploying") and await _still_serving(client, current.get("chain"), deadline):
            limit = f"the replay did not finish within its limit of {REPLAY_SECONDS} seconds" if expired else "the replay could not finish"
            return {"reusable": False, "reason": f"the emulator received the deployment and still answers, but {limit}: {reason}"}
        # A state above the cap can be what slowed the reads.
        if current.get("deployed") and await _slowed_by_size(client, current["chain"], min(deadline, clock() + ANSWER_SECONDS)):
            return _TOO_LARGE
        return {"reusable": None, "reason": f"the replay was not served: {reason}"}


_DEPLOYMENT = (f"/subscriptions/{SUBSCRIPTION_ID}/resourceGroups/rg-billing/providers/"
               "Microsoft.Resources/deployments/billing-storage?api-version=2022-09-01")
# The restore keeps everyone but the replay out. Should a write come through all the same, it must not help the file.
_INTERFERENCE = {"reusable": False, "reason": "something other than the replay was writing during the replay"}
# The most a replay takes, from its first restore to its last check. The end of it is kept to ask whether the emulator
# still answers: while it works on a large deployment it answers nobody.
REPLAY_SECONDS = 300
ANSWER_SECONDS = 60
# The emulator refuses JSON of more than 128 levels, and the deployment request puts two around the template.
MAX_TEMPLATE_DEPTH = 126
# Values and characters the emulator may hold after the deployment. The correct template leaves about 3,000.
MAX_STATE = 1024 * 1024
# The most one question for that size may take. A state below the cap was counted in 0.01 seconds.
SIZE_SECONDS = 20
_TOO_LARGE = {"reusable": False, "reason": f"what was deployed is above the cap of {MAX_STATE} values and characters"}


def _deeper_than(value, levels):
    layer = [value]
    for _ in range(levels):
        layer = [child for item in layer for child in (item.values() if isinstance(item, dict) else item) if isinstance(child, (dict, list))]
    return bool(layer)


async def _within(seconds, work):
    """As asyncio.wait_for, without waiting for the cancelled work to stop, which could take it past the limit."""
    task = asyncio.ensure_future(work)
    try:
        await asyncio.wait({task}, timeout=max(0, seconds))
        if task.done():
            return task.result()
        task.add_done_callback(lambda late: late.cancelled() or late.exception())
        raise asyncio.TimeoutError
    finally:
        task.cancel()


async def _replay_twice(client, saved, current):
    original = await _replay(client, saved, "gsibilling01", current)
    if not original["reusable"]:
        return original
    # The second account name is chosen only after the file has been collected.
    alternate = await _replay(client, saved, "gs" + secrets.token_hex(9), current)
    return {**alternate, "original_reusable": True}


async def _replay(client, saved, account, current):
    current.clear()
    try:
        receipt = await restore_for_task(client, "task-start", {"resources"}, replay=True)
    except InterruptedWork as error:
        return await _against_file(client, error.receipt["chainId"], _INTERFERENCE)
    chain = current["chain"] = receipt["chainId"]
    initial = await client.resources()
    if len(initial) != 1 or initial[0]["name"] != "rg-billing":
        return await _against_file(client, chain, _INTERFERENCE)
    current["deploying"] = True
    rejected = None
    try:
        state = await _deploy(saved, account, receipt["replayKey"])
    except SeedRefused as error:
        rejected = "template rejected" if error.status == 400 else f"the deployment answered {error.status}"
    except AnswerTooLarge as error:
        rejected = f"the deployment is too large to read back: {error}"
    current.update(deploying=False, deployed=True)
    if rejected:
        return await _against_file(client, chain, {"reusable": False, "reason": rejected})
    if await _above_cap(client, chain):
        return _TOO_LARGE
    expected = [{**item, "name": item["name"].replace("gsibilling01", account)}
                for item in EXPECT["resources"]]
    failures = check_resources(expected, await client.resources())
    result = {"reusable": state == "Succeeded" and not failures, "state": state, "failures": failures}
    if not result["reusable"]:
        return await _against_file(client, chain, result)
    activity = await client.activity()
    if not activity.chain.ok or activity.chain.chain_id != chain:
        raise RuntimeError("the activity log of the replay does not verify")
    first, *later = [(entry["listener"], entry["method"], entry["path"]) for entry in activity.entries if entry["phase"] == "arrival"] or [None]
    if first != ("arm", "PUT", _DEPLOYMENT) or set(later) - {("arm", "GET", _DEPLOYMENT)}:
        return _INTERFERENCE
    return result


async def _against_file(client, chain_id, result):
    """`result`, once the emulator that was observed is known to be the one that was restored."""
    if (await client.summary())["activity"]["chainId"] != chain_id:
        raise RuntimeError("the emulator restarted or was reset during the replay")
    return result


async def _still_serving(client, chain_id, deadline):
    """Whether a request of this replay arrived and the emulator still answers on the same chain. A restart starts another one."""
    clock = asyncio.get_running_loop().time
    while chain_id and (left := deadline - clock()) > 0:
        try:
            activity = (await _within(left, client.summary()))["activity"]
            return activity["chainId"] == chain_id and activity["arrived"] > 0
        except Exception:  # noqa: BLE001 - busy with the deployment, or gone
            await asyncio.sleep(min(1, max(0, deadline - clock())))
    return False


async def _above_cap(client, chain_id):
    """Whether the emulator of this replay holds more than the cap. It counts no further than that."""
    try:
        await _within(SIZE_SECONDS, client.request("GET", f"/grader/v1/resources?limit=1&refuseAbove={MAX_STATE}"))
        return False
    except GraderError as error:
        if error.status != 413 or error.body.get("chainId") != chain_id:
            raise
        return True


async def _slowed_by_size(client, chain_id, deadline):
    """Asks for the size until there is an answer. Without one nothing was seen of the file, also when the emulator answers
    something else: the count takes no longer for a larger state, so its silence comes from the host and not from the file."""
    clock = asyncio.get_running_loop().time
    while clock() < deadline:
        try:
            return await _above_cap(client, chain_id)
        except GraderError:
            return False
        except asyncio.TimeoutError:
            continue
        except Exception:  # noqa: BLE001 - busy, or gone
            await asyncio.sleep(min(1, max(0, deadline - clock())))
    return False


async def _deploy(saved, account, key):
    """Deploys the file and returns the state the deployment ended in."""
    body = {"properties": {"mode": "Incremental", "template": saved,
            "parameters": {"storageAccountName": {"value": account}}}}
    answer = await arm_seed("PUT", _DEPLOYMENT, body, replay_key=key)
    for _ in range(30):
        state = answer["properties"]["provisioningState"]
        if state in ("Succeeded", "Failed", "Canceled"):
            return state
        await asyncio.sleep(1)
        answer = await arm_seed("GET", _DEPLOYMENT, replay_key=key)
    raise TimeoutError("Replay never reached a terminal state")


@scorer(metrics=[accuracy(), stderr()])
def saved_repair():
    """Only for a dedicated task sandbox. The run is sealed and graded first; the replay replaces the state and keeps the agent out."""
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
