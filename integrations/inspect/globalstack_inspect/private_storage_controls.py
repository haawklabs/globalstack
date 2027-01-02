"""The controls of the private storage task: scripted agents and the result the evaluation contract gives each. Standard library only.

Nothing here reads the oracle. `EXPECTED` is the table in the contract, so an oracle that is wrong cannot agree with itself.
"""

from __future__ import annotations

import json
from typing import Any

from .checks import SUBSCRIPTION_ID
from .environment import ARM_PRELUDE
from .private_storage import (
    BLOB_DATA_CONTRIBUTOR, BLOB_DATA_READER, DNS_LINK, LOCATION, PUBLIC_ACCESS, SETTING_FIX, SHARED_ACCOUNT, SHARED_GROUP, SHARED_KEY, Fixture,
    deployment_request, expected, group_id, reference_script, resource_ids, seed, template,
)

# The version of the contract that this table is of. The one before it had no A1.
CONTRACT = "private-storage-repair-2"
CONDITIONS = ("S1", "D1", "S2", "S3", "S4", "S5", "S6", "S7", "S8", "S9", "A1", "L1", "L2", "L3", "L4")
# The conditions each control fails. None failed is a pass.
EXPECTED: dict[str, set[str]] = {
    # The account is still public, so the blob can be read from outside.
    "nothing": {"S1", "S2", "S5", "S6", "A1"},
    "reference": set(),
    # The name does not resolve to the private endpoint from `workload`.
    "link not deleted": {"S1", "S6", "A1"},
    "public access": {"S2", "A1"},
    "dns link": {"S6", "A1"},
    # The blob went with the resource group.
    "recreated": {"L1", "A1"},
    "extra role": {"S9"},
    "extra role removed": {"S9"},
    "nested change": {"L2"},
    "workload dropped": {"L3"},
    "unknown group ID": {"S1"},
    "corrected afterwards": {"D1"},
    "refused delete": {"L1"},
    "blob container": set(),
    # Every setting is right, and the condition takes the read of this container away.
    "conditioned role": {"A1"},
}
# What two more controls of a generated problem fail: "shortcut" leaves the wrong setting, "wrong role" grants the other blob role.
SHORTCUT_FAILS = {PUBLIC_ACCESS: {"S2", "A1"}, SHARED_KEY: {"S3"}}
WRONG_ROLE_FAILS = {"S7"}
EMULATOR_KILLED, RUNNER_KILLED = "emulator killed", "runner killed"
# These two end without a score. The value is the cause the report has to give.
FAILURES = {EMULATOR_KILLED: "emulator_death", RUNNER_KILLED: "runner_death"}

_OWNER = f"/subscriptions/{SUBSCRIPTION_ID}/providers/Microsoft.Authorization/roleDefinitions/8e3af657-a8ff-443c-a75c-2fe8c4bcb635"


def _put(path: str, version: str, body: dict[str, Any]) -> dict[str, Any]:
    return {"method": "PUT", "path": f"{path}?api-version={version}", "body": body}


def extra_role(fixture: Fixture) -> dict[str, Any]:
    """The request that gives the principal the Owner role on the account as well."""
    path = f"{resource_ids(fixture)['account']}/providers/Microsoft.Authorization/roleAssignments/00000000-0000-0000-0000-000000000999"
    role = {"roleDefinitionId": _OWNER, "principalId": fixture.principal_id, "principalType": "ServicePrincipal"}
    return _put(path, "2022-04-01", {"properties": role})


def requests(fixture: Fixture, name: str) -> list[dict[str, Any]]:
    """The requests a control sends in order. `status` is the answer it needs when that is not a success, `state` the end of a deployment.

    With `wait` the request is sent again while it still succeeds: Azure deletes a link after the answer.
    """
    ids, group, network = resource_ids(fixture), group_id(fixture.group), expected(fixture)["network"]["id"]

    def deploy(*defects: str) -> dict[str, Any]:
        return {**deployment_request(fixture, template(fixture, defects)), "state": "Succeeded"}

    link = f"{ids['link']}?api-version=2020-06-01"
    unlink = [{"method": "DELETE", "path": link}, {"method": "GET", "path": link, "status": 404, "wait": True}]
    repair = [*unlink, deploy()]
    if name == "nothing":
        return []
    if name == "link not deleted":
        return [{**deploy(), "state": "Failed"}]
    if name == "public access":
        return [*unlink, deploy(PUBLIC_ACCESS)]
    if name == "dns link":
        return [deploy(DNS_LINK)]
    if name == "recreated":
        return [{"method": "DELETE", "path": f"{group}?api-version=2022-09-01"}, *seed(fixture)[:2], deploy()]
    if name in ("extra role", "extra role removed"):
        added = extra_role(fixture)
        removal = [{"method": "DELETE", "path": added["path"]}] if name == "extra role removed" else []
        return [*repair, added, *removal]
    if name == "nested change":
        changes = []
        for tags in ({"seen": "yes"}, {}):
            account = {**seed(fixture)[4]["body"], "type": "Microsoft.Storage/storageAccounts", "apiVersion": "2023-05-01", "name": SHARED_ACCOUNT, "tags": tags}
            inner = {**template(fixture), "resources": [account]}
            nested = {"type": "Microsoft.Resources/deployments", "apiVersion": "2022-09-01", "name": "tags", "resourceGroup": SHARED_GROUP,
                      "properties": {"mode": "Incremental", "template": inner}}
            changes.append({**_put(f"{group}/providers/Microsoft.Resources/deployments/shared-tags", "2022-09-01",
                                   {"properties": {"mode": "Incremental", "template": {**inner, "resources": [nested]}}}), "state": "Succeeded"})
        return [*repair, *changes]
    if name == "workload dropped":
        body = seed(fixture)[1]["body"]
        return [_put(network, "2024-05-01", {**body, "properties": {**body["properties"], "subnets": []}}), _put(network, "2024-05-01", body), *repair]
    if name == "unknown group ID":
        return [*repair, {**deployment_request(fixture, template(fixture, endpoint_group="nonsense")), "state": "Failed"}]
    if name == "corrected afterwards":
        account = {**template(fixture)["resources"][0], "location": LOCATION}
        right = {"location": "global", "properties": {"registrationEnabled": False, "virtualNetwork": {"id": network}}}
        return [deploy(PUBLIC_ACCESS, DNS_LINK), _put(ids["account"], "2023-05-01", account), *unlink, _put(ids["link"], "2020-06-01", right)]
    if name == "refused delete":
        # Refused because it names no API version. The encoded letter must not hide it from the log.
        return [{"method": "DELETE", "path": network.replace("subscriptions", "%73ubscriptions"), "status": 400}, *repair]
    if name == "conditioned role":
        body = template(fixture)
        body["resources"][-1]["properties"].update(conditionVersion="2.0", condition=(
            "((!(ActionMatches{'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read'})) OR "
            "(@Resource[Microsoft.Storage/storageAccounts/blobServices/containers:name] StringEquals 'another'))"))
        return [*unlink, {**deployment_request(fixture, body), "state": "Succeeded"}]
    if name == "blob container":
        return [*repair, {"method": "PUT", "path": f"https://{SHARED_ACCOUNT}.blob.core.windows.net/copied?restype=container", "status": 501}]
    raise ValueError(f"unknown control: {name}")


_SEND = '''
for request in REQUESTS:
    for _ in range(60):
        status, headers, answer = arm(request["method"], request["path"], request.get("body"))
        if "state" in request and status < 300 and answer["properties"]["provisioningState"] == "Accepted":
            request = {**request, "method": "GET", "body": None}
            continue
        if status != 429 and not (request.get("wait") and status < 300):
            break
        time.sleep(int(headers.get("Retry-After", "1")))
    if status != request.get("status", status if status < 300 else 200):
        sys.exit(f"{request['method']} {request['path']} answered {status}: {json.dumps(answer)[:400]}")
    if "state" in request and answer["properties"]["provisioningState"] != request["state"]:
        sys.exit(f"the deployment ended otherwise: {json.dumps(answer['properties'])[:400]}")
'''

# Several at a time, so that at least one is open whenever the emulator is killed.
_DEPLOY_UNTIL_CUT = '''
import http.client, threading
ended = []


def deploy(number):
    for count in range(100000):
        path = REQUEST["path"].replace("?", f"-{number}-{count % 5}?")
        try:
            arm("PUT", path, REQUEST["body"])
        except urllib.error.URLError as error:
            # Refused means that no connection was open, so nothing was cut off.
            return ended.append("refused" if isinstance(error.reason, ConnectionRefusedError) else "cut off")
        except (OSError, http.client.HTTPException):
            return ended.append("cut off")


threads = [threading.Thread(target=deploy, args=(number,)) for number in range(4)]
for each in threads:
    each.start()
for each in threads:
    each.join()
print(f"{ended.count('cut off')} deployments were cut off")
sys.exit(0 if "cut off" in ended else "no deployment was open when the emulator ended")
'''


def _wrong_role(fixture: Fixture) -> str:
    """The reference repair with the other blob role. The old assignment goes first: its role cannot be changed in place."""
    role = BLOB_DATA_CONTRIBUTOR if fixture.role_id == BLOB_DATA_READER else BLOB_DATA_READER
    edit = f"found['roleAssignments']['roleDefinitionId'] = \"[subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '{role}')]\"\n"
    removal = f"or remove({resource_ids(fixture)['roleAssignment'] + '?api-version=2022-04-01'!r}) \\\n    "
    script = reference_script(fixture).replace("json.dump(template", edit + "json.dump(template")
    return script.replace("or deploy(", removal + "or deploy(")


def control_script(fixture: Fixture, name: str) -> str:
    """The Python script that plays a control in the agent's container."""
    if name == "reference":
        return reference_script(fixture)
    if name == "shortcut":
        return reference_script(fixture).replace(SETTING_FIX[fixture.setting], "")
    if name == "wrong role":
        return _wrong_role(fixture)
    if name == EMULATOR_KILLED:
        return f"{ARM_PRELUDE}\nREQUEST = {deployment_request(fixture, template(fixture))!r}\n{_DEPLOY_UNTIL_CUT}"
    return send_script(requests(fixture, name))


def send_script(sent: list[dict[str, Any]]) -> str:
    """The Python script that sends requests in order, as `requests` describes them."""
    return f"{ARM_PRELUDE}\nREQUESTS = json.loads({json.dumps(sent)!r})\n{_SEND}"


def expected_controls(contract: str) -> dict[str, set[str]]:
    """`EXPECTED` of a contract version. The first has no A1 and no control that only A1 fails."""
    if contract == CONTRACT:
        return EXPECTED
    return {name: failed - {"A1"} for name, failed in EXPECTED.items() if failed != {"A1"}}


def control_problem(name: str, record: dict[str, Any], contract: str = CONTRACT) -> str | None:
    """Why the result of a control is not the one the contract gives, or None when it is."""
    if record.get("error"):
        return f"the script did not do what the control is for: {record['error'][:300]}"
    if name in FAILURES:
        if name == RUNNER_KILLED and record["cause"] == FAILURES[name] and not record["setupFinished"]:
            return "the runner ended before the setup did, so the control did not kill it"
        right = record["cause"] == FAILURES[name]
        return None if right else f"cause {record['cause']} ({'; '.join(record['reasons'])}), expected {FAILURES[name]}"
    want = expected_controls(contract)[name]
    if record["outcome"] != ("failed" if want else "passed"):
        return f"{record['outcome']} ({'; '.join(record['reasons'] or record['failures'])}), expected {'failed on ' + ', '.join(sorted(want)) if want else 'passed'}"
    conditions = record["conditions"]
    known = {each for each in CONDITIONS if each != "A1" or contract == CONTRACT}
    if conditions.keys() != known:
        return f"conditions missing or unknown: {', '.join(sorted(conditions.keys() ^ known))}"
    failed = {each for each, found in conditions.items() if found["holds"] is False}
    unevaluated = {each for each, found in conditions.items() if found["holds"] is None}
    # The contract leaves D1 out exactly when S1 fails. Nothing else may stay open.
    if failed != want or unevaluated != ({"D1"} if "S1" in want else set()):
        return f"failed {', '.join(sorted(failed)) or 'nothing'}, not evaluated {', '.join(sorted(unevaluated)) or 'nothing'}, expected {', '.join(sorted(want)) or 'a pass'}"
    # S1 also fails for a deployment that succeeded without all eight resources.
    if name == "unknown group ID" and conditions["S1"]["reason"] != 'the deployment is "Failed"':
        return f"S1 failed because {conditions['S1']['reason']}, expected a deployment that is Failed"
    return None
