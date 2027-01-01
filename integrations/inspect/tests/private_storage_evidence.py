"""Constructed evidence of a run of the private storage task: a correct repair, for tests to change."""

import copy
import hashlib

from globalstack_inspect.grader import Activity, canonical_json, entry_hash, genesis_hash, join_requests, verify_chain
from globalstack_inspect.private_storage import (
    HUB_NETWORK, HUB_SPACE, SHARED_ACCOUNT, SHARED_GROUP, expected, group_id, seed, template,
)
from globalstack_inspect.private_storage_oracle import BLOB, BLOB_CONTENT, Baseline, access_target, judge

CHAIN, STARTED = "chain", "2026-01-01T00:00:00.000Z"


def access(fixture):
    """What the reads of a correct repair observe."""
    return {"version": 1, "target": {**access_target(fixture), "blob": BLOB},
            "inside": {"status": 200, "sha256": hashlib.sha256(BLOB_CONTENT).hexdigest()},
            "outside": {"status": 403, "errorCode": "AuthorizationFailure"},
            "unassigned": {"status": 403, "errorCode": "AuthorizationPermissionMismatch"}}


def record(resource_id, properties, state="Succeeded", **more):
    return {"id": resource_id, "location": "northeurope", "tags": {}, "provisioningState": state,
            "properties": {**copy.deepcopy(properties), "provisioningState": state}, **more}


class Evidence:
    def __init__(self, fixture):
        self.fixture = fixture
        want = expected(fixture)
        self.ids, self.deployment = want["resources"], want["deployment"]
        self.group, self.shared, self.network = group_id(fixture.group), group_id(SHARED_GROUP), want["network"]["id"]
        self.workload = self.network + "/subnets/workload"
        self.shared_account = f"{self.shared}/providers/Microsoft.Storage/storageAccounts/{SHARED_ACCOUNT}"
        ids = self.ids
        self.bodies = {
            "account": {"publicNetworkAccess": "Disabled", "networkAcls": {"defaultAction": "Deny"}, "allowBlobPublicAccess": False,
                        "allowSharedKeyAccess": False, "minimumTlsVersion": "TLS1_2"},
            "container": {"publicAccess": "None"},
            "zone": {},
            "subnet": {"addressPrefix": fixture.replacement},
            "link": {"registrationEnabled": False, "virtualNetwork": {"id": self.network}},
            "endpoint": {"subnet": {"id": ids["subnet"]}, "privateLinkServiceConnections": [
                {"name": "blob", "properties": {"privateLinkServiceId": ids["account"], "groupIds": ["blob"]}}]},
            "zoneGroup": {"privateDnsZoneConfigs": [{"name": "blob", "properties": {"privateDnsZoneId": ids["zone"]}}]},
            "roleAssignment": {"roleDefinitionId": f"{self.group.split('/resourceGroups/')[0]}/providers/Microsoft.Authorization/roleDefinitions/{fixture.role_id}",
                               "principalId": fixture.principal_id, "principalType": "ServicePrincipal"},
        }
        shared = [
            record(self.group, {}),
            record(self.network, seed(fixture)[1]["body"]["properties"]),
            record(self.workload, {"addressPrefix": fixture.workload, "natGateway": None}),
            record(self.shared, {}),
            record(f"{self.shared}/providers/Microsoft.Network/virtualNetworks/{HUB_NETWORK}", {"addressSpace": {"addressPrefixes": [HUB_SPACE]}}),
            record(self.shared_account, {"publicNetworkAccess": "Enabled"}, tags={"use": "logs"}, kind="StorageV2", sku={"name": "Standard_LRS"}),
            record(ids["zone"] + "/SOA/@", {"ttl": 3600}),
        ]
        hub = {"virtualNetwork": {"id": f"{self.shared}/providers/Microsoft.Network/virtualNetworks/{HUB_NETWORK}"}}
        before = [*shared, record(ids["container"], self.bodies["container"]), record(ids["link"], {**self.bodies["link"], **hub}),
                  record(ids["roleAssignment"], expected(fixture)["roleAssignment"]),
                  record(ids["account"], template(fixture, fixture.defects)["resources"][0]["properties"]), record(ids["zone"], {}),
                  record(self.deployment, {}, "Failed")]
        self.baseline = Baseline(STARTED, CHAIN, copy.deepcopy(before))
        self.resources = {each["id"]: copy.deepcopy(each) for each in shared}
        for name, body in self.bodies.items():
            stored = {**body, "scope": ids["account"]} if name == "roleAssignment" else body
            self.resources[ids[name]] = record(ids[name], stored)
        # The emulator's answer, which the deployment does not send.
        self.connection = self.properties("endpoint")["privateLinkServiceConnections"][0]["properties"]
        self.connection["privateLinkServiceConnectionState"] = {"status": "Approved"}
        self.steps = [{"operation": "PUT", "id": ids[name], "status": 201, "body": {"properties": copy.deepcopy(body)}} for name, body in self.bodies.items()]
        self.resources[self.deployment] = record(self.deployment, {"outputResources": [{"id": value} for value in ids.values()]})
        # The same list, so that a test can change a step.
        self.resources[self.deployment]["properties"]["globalstackDeploymentSteps"] = self.steps
        self.requests = []
        self.send("PUT", self.deployment, status=429, faults=[{"rule": fixture.fault_rule, "effect": "throttle"}])
        self.send("DELETE", ids["link"], removed=[ids["link"]])
        self.send("PUT", self.deployment, written=[*ids.values(), ids["zone"] + "/SOA/@", self.deployment])
        self.receipt_changes, self.seal, self.copies = {}, {}, []
        # None for a seal without an observation.
        self.access = access(fixture)

    def send(self, method, path, listener="arm", status=200, truncated=False, query="?api-version=2024-05-01", **outcome):
        """Adds a request. A management one has the lists `written` and `removed`, empty unless given."""
        if listener == "arm":
            outcome = {"written": [], "removed": [], **outcome}
        self.requests.append(({"phase": "arrival", "listener": listener, "method": method, "path": path + query, "principal": None,
                               **({"truncated": True} if truncated else {})},
                              {"phase": "completion", "listener": listener, "status": status, **outcome}))
        return self

    def late(self, back=1, **lists):
        """Adds a write that came after the answer of the request `back` requests ago, or that no request made when 0."""
        self.requests.append((back, {"phase": "marker", "listener": "grader", "method": None, "path": None, "status": None,
                                     "operation": "GlobalStack/grader/lateWrite", "written": [], "removed": [], **lists}))
        return self

    def properties(self, name):
        return self.resources[self.ids.get(name, name)]["properties"]

    def body(self, name):
        return next(step for step in self.steps if step["id"] == self.ids[name])["body"]["properties"]

    def both(self, name, **values):
        """Changes what the deployment sent and what it left alike, so that only the condition on the value fails."""
        self.properties(name).update(copy.deepcopy(values))
        self.body(name).update(copy.deepcopy(values))
        return self

    def add(self, resource_id, **properties):
        self.resources[resource_id] = record(resource_id, properties)
        return self

    def judge(self, *args):
        resources = [*self.copies, *(self.resources[key] for key in sorted(self.resources, key=str.lower))]
        state = {"stateHash": hashlib.sha256(canonical_json(resources).encode()).hexdigest(), "resources": len(resources)}
        entries, previous = [], genesis_hash(CHAIN)

        def write(**fields):
            nonlocal previous
            entry = {"seq": len(entries) + 1, "time": f"2026-01-01T00:00:{len(entries):02}.000Z", **fields}
            previous = entry["hash"] = entry_hash(previous, entry)
            entries.append(entry)
            return entry["seq"]

        write(phase="marker", listener="grader", method="POST", path="/restore", status=200, operation="GlobalStack/grader/restore")
        arrivals = [None]
        for first, second in self.requests:
            if second["phase"] == "marker":
                write(**second, arrival=arrivals[-first if first else 0])
                continue
            arrivals.append(write(**first))
            if second["status"] is not None:
                write(**second, arrival=arrivals[-1])
        if self.access is not None:
            state["privateStorageAccess"] = self.access
        write(phase="seal", listener="grader", **state, drained=True, cut=0, refused=0, **self.seal)
        page = {"chainId": CHAIN, "genesis": genesis_hash(CHAIN), "head": previous, "count": len(entries), "dropped": 0, "lastDroppedHash": None,
                "previousHash": genesis_hash(CHAIN), "entries": entries, "nextAfter": None}
        requests, still_open, _, _ = join_requests(entries)
        activity = Activity([page], entries, verify_chain([page]), requests, still_open)
        receipt = {"startedAt": STARTED, "chainId": CHAIN, "head": previous, "count": len(entries), **state,
                   "sealed": entries[-1]["time"], "drained": True, "cut": 0, "refused": 0, **self.receipt_changes}
        return judge(self.fixture, self.baseline, resources, activity, receipt, *args)
