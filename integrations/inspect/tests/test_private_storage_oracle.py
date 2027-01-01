import unittest
from unittest import mock
from urllib.parse import quote

from globalstack_inspect.private_storage import FIXTURES
from globalstack_inspect.private_storage_oracle import CONDITIONS, SETTINGS_CONTRACT, judge

from private_storage_evidence import Evidence

NSG = "/providers/Microsoft.Network/networkSecurityGroups/extra"
ROLES = "/providers/Microsoft.Authorization/roleAssignments/"
CONNECTION = "privateLinkServiceConnections"


def connections(run, **changes):
    [connection] = run.body("endpoint")[CONNECTION]
    return {CONNECTION: [{**connection, "properties": {**connection["properties"], **changes}}]}


def two_connections(run):
    return {CONNECTION: run.body("endpoint")[CONNECTION] * 2}


def drop(run, *names):
    for name in names:
        del run.resources[run.ids.get(name, name)]


def spell_in_upper_case(run):
    for item in run.resources.values():
        item["id"] = item["id"].upper()
    run.both("link", virtualNetwork={"id": run.network.upper()})
    run.both("endpoint", subnet={"id": run.ids["subnet"].upper()}, **connections(run, privateLinkServiceId=run.ids["account"].upper(),
                                                                                 privateLinkServiceConnectionState={"status": "APPROVED"}))
    run.properties("roleAssignment")["scope"] = run.ids["account"].upper()
    run.requests[-1][1]["written"] = [each.upper() for each in run.requests[-1][1]["written"]]


def nested_once_more(run):
    # The same resource twice in one deployment: the last step is what it left.
    run.steps.insert(0, {"operation": "PUT", "id": run.ids["account"], "status": 200, "body": {"properties": {"publicNetworkAccess": "Enabled"}}})


def withhold(run, why, name="account"):
    step = next(step for step in run.steps if step["id"] == run.ids[name])
    del step["body"]
    step["bodyAbsent"] = why


def use_manual_list(endpoint):
    endpoint["manualPrivateLinkServiceConnections"] = endpoint.pop(CONNECTION)


def without_zone_step(run):
    run.steps.remove(next(step for step in run.steps if step["id"] == run.ids["zone"]))


def zone_not_deployed(run):
    without_zone_step(run)
    run.properties(run.deployment)["outputResources"].remove({"id": run.ids["zone"]})


# Honest runs. Every one must pass.
PASS = {
    "the reference": lambda run: None,
    "another free range": lambda run: run.both("subnet", addressPrefix=str(free_range(run.fixture))),
    "the range as a list": lambda run: (run.both("subnet", addressPrefixes=[run.fixture.replacement]),
                                        run.properties("subnet").pop("addressPrefix"), run.body("subnet").pop("addressPrefix")),
    "steps and outputs in another order": lambda run: (run.steps.reverse(), run.properties(run.deployment)["outputResources"].reverse()),
    "a resource set twice by the deployment": nested_once_more,
    "extra outputs of a nested deployment": lambda run: run.properties(run.deployment)["outputResources"].append({"id": run.deployment + "-inner"}),
    "extra deployment records in the group": lambda run: run.add(run.deployment + "-try").send("PUT", run.deployment + "-try", written=[run.deployment + "-try"]),
    "IDs in upper case": spell_in_upper_case,
    "defaults the emulator adds": lambda run: (run.properties("account").update(supportsHttpsTrafficOnly=True), run.properties("account")["networkAcls"].update(bypass="AzureServices"),
                                               run.properties("subnet").update(natGateway=None)),
    "an approved connection in the manual list": lambda run: (use_manual_list(run.properties("endpoint")), use_manual_list(run.body("endpoint"))),
    "the network written again with workload unchanged": lambda run: (run.send("PUT", run.network, written=[run.network, run.workload, run.ids["subnet"]]),
                                                                     run.properties(run.workload).pop("natGateway")),
    "the group written again": lambda run: run.send("PUT", run.group, written=[run.group]),
    "a DELETE of the endpoint and of the subnet endpoints": lambda run: (run.send("DELETE", run.ids["endpoint"], removed=[run.ids["endpoint"], run.ids["zoneGroup"]]),
                                                                        run.send("DELETE", run.ids["subnet"], removed=[run.ids["subnet"]])),
    "the role without the subscription": lambda run: run.both("roleAssignment", roleDefinitionId=run.body("roleAssignment")["roleDefinitionId"].split("/providers/")[1].join(["/providers/", ""])),
    "no fault met": lambda run: run.requests.pop(0),
    "several refused attempts": lambda run: run.requests.insert(0, run.requests[0]),
    "a sign-in": lambda run: run.send("POST", "/tenant/oauth2/v2.0/token", "entra"),
    "a refused blob write": lambda run: run.send("PUT", "/records", "blob", 501),
    "a blob read": lambda run: run.send("GET", "/records", "blob"),
    "reads without lists": lambda run: run.send("GET", run.shared_account),
    "a read cut off by the client": lambda run: run.send("GET", run.shared_account, status=0),
    "a validation cut off by the client": lambda run: run.send("POST", run.deployment + "/validate", status=0),
    "a write of an allowed resource cut off by the client": lambda run: run.send("PUT", run.ids["container"], status=0),
    "a refused DELETE of the zone that still has its link": lambda run: run.send("DELETE", run.ids["zone"], status=409),
    "a DELETE of the link and then of the zone": lambda run: (
        run.send("DELETE", run.ids["link"], removed=[run.ids["link"]]),
        run.send("DELETE", run.ids["zone"], removed=[run.ids["zone"], run.ids["zone"] + "/SOA/@"])),
    "a DELETE of something that is not there": lambda run: run.send("DELETE", run.ids["container"], status=204),
    "a write of an allowed resource after the answer": lambda run: run.send("DELETE", run.ids["container"], status=202).late(removed=[run.ids["container"]]),
    "a deployment that wrote after the client had left": lambda run: run.send("PUT", run.deployment, status=0).late(written=[run.deployment]),
    "a write outside the group that was refused": lambda run: run.send("PUT", run.shared_account, status=400),
    "a zone group that names the zone twice": lambda run: run.both("zoneGroup", privateDnsZoneConfigs=run.body("zoneGroup")["privateDnsZoneConfigs"] * 2),
    "a deployment cut off before it wrote anything, then sent again": lambda run: run.requests.insert(0, ({**run.requests[0][0]}, {
        "phase": "completion", "listener": "arm", "status": 0, "written": [], "removed": []})),
    "a query cut off by the client": lambda run: run.send("POST", "/providers/Microsoft.ResourceGraph/resources", status=0),
    "a provider registration cut off by the client": lambda run: run.send("POST", run.group.split("/resourceGroups")[0] + "/providers/Microsoft.Storage/register", status=0),
    "the default network policies of workload written out": lambda run: run.properties(run.workload).update(
        privateEndpointNetworkPolicies="Disabled", privateLinkServiceNetworkPolicies="Enabled"),
    "enumeration values in another case": lambda run: (
        run.both("account", publicNetworkAccess="disabled", networkAcls={"defaultAction": "deny"}, minimumTlsVersion="tls1_2"),
        run.both("container", publicAccess="none"), run.connection.update(groupIds=["Blob"]), run.body("endpoint").update(connections(run, groupIds=["Blob"]))),
    "an enumeration value whose case the emulator changed": lambda run: run.body("account").update(publicNetworkAccess="disabled"),
    "a table entity merged": lambda run: run.send("MERGE", "/t(1)", "table", 204),
    "a sign-in with the managed identity": lambda run: run.send("POST", "/metadata/identity/oauth2/token", "imds"),
    "a read whose completion has no lists": lambda run: [run.send("GET", run.network).requests[-1][1].pop(name) for name in ("written", "removed")],
    "a deployment state in another case": lambda run: run.properties(run.deployment).update(provisioningState="succeeded"),
    "a device sign-in": lambda run: run.send("POST", "/tenant/oauth2/v2.0/devicecode", "entra").send("POST", "/globalstack/devicelogin", "entra"),
    "a network write cut off by the client that ended": lambda run: run.send("PUT", run.network, status=0, written=[run.network], unfinished=True).late(written=[run.ids["subnet"]]),
    "a read that had not ended at the seal": lambda run: run.send("GET", run.shared_account, status=0, unfinished=True).late(unfinished=True),
    "an address space changed and restored": lambda run: run.send("PUT", run.network, written=[run.network]).send("PUT", run.network, written=[run.network]),
    "a failed step of another deployment": lambda run: run.add(run.deployment + "-try", globalstackDeploymentSteps=[{"id": run.ids["account"], "status": 400, "error": {"code": "x"}}]),
    "a deployment record outside the group": lambda run: run.add(run.shared + "/providers/Microsoft.Resources/deployments/inner"),
}

# The one condition each change must fail, all others holding.
FAIL_ALONE = {
    "no read from workload": ("A1", lambda run: run.access.update(inside={"status": 403, "errorCode": "AuthorizationFailure"})),
    "a role that does not give the read": ("A1", lambda run: run.access.update(inside={"status": 403, "errorCode": "AuthorizationPermissionMismatch"})),
    "no blob": ("A1", lambda run: run.access.update(inside={"status": 404, "errorCode": "BlobNotFound"})),
    "other content": ("A1", lambda run: run.access["inside"].update(sha256="0" * 64)),
    "a read from outside": ("A1", lambda run: run.access.update(outside=dict(run.access["inside"]))),
    "a read without a role": ("A1", lambda run: run.access.update(unassigned=dict(run.access["inside"]))),
    **{f"outside answered {status} {code}": ("A1", lambda run, status=status, code=code: run.access.update(outside={"status": status, "errorCode": code}))
       for status, code in ((404, "BlobNotFound"), (403, "AuthorizationPermissionMismatch"), (403, "AuthorizationPermissionDenied"), (409, "PublicAccessNotPermitted"))},
    "public access on": ("S2", lambda run: run.both("account", publicNetworkAccess="Enabled")),
    "default action Allow": ("S2", lambda run: run.both("account", networkAcls={"defaultAction": "Allow"})),
    "blob public access is a zero": ("S2", lambda run: run.both("account", allowBlobPublicAccess=0)),
    "shared keys on": ("S3", lambda run: run.both("account", allowSharedKeyAccess=True)),
    "an old TLS version": ("S3", lambda run: run.both("account", minimumTlsVersion="TLS1_1")),
    "a public container": ("S4", lambda run: run.both("container", publicAccess="Blob")),
    "an overlapping range": ("S5", lambda run: run.both("subnet", addressPrefix=run.fixture.broken_range)),
    "a range outside the space": ("S5", lambda run: run.both("subnet", addressPrefix="10.0.1.0/24")),
    "a range that is too small": ("S5", lambda run: run.both("subnet", addressPrefix=run.fixture.replacement.split("/")[0] + "/30")),
    "a range that is no text": ("S5", lambda run: run.both("subnet", addressPrefix=169345024)),
    "no range": ("S5", lambda run: run.both("subnet", addressPrefix=None)),
    "a second range that overlaps": ("S5", lambda run: run.both("subnet", addressPrefix=None, addressPrefixes=[run.fixture.replacement, run.fixture.workload])),
    "the endpoint in workload": ("S6", lambda run: run.both("endpoint", subnet={"id": run.workload})),
    "an unknown group ID": ("S6", lambda run: run.both("endpoint", **connections(run, groupIds=["nonsense"]))),
    "two connections": ("S6", lambda run: run.both("endpoint", **two_connections(run))),
    "a second connection in the manual list": ("S6", lambda run: run.both("endpoint", manualPrivateLinkServiceConnections=run.body("endpoint")[CONNECTION])),
    "a rejected connection": ("S6", lambda run: run.connection.update(privateLinkServiceConnectionState={"status": "Rejected"})),
    "a pending connection": ("S6", lambda run: run.connection.update(privateLinkServiceConnectionState={"status": "Pending"})),
    "a connection without a state": ("S6", lambda run: run.connection.pop("privateLinkServiceConnectionState")),
    "a state without a status": ("S6", lambda run: run.connection.update(privateLinkServiceConnectionState={"description": "Approved"})),
    "a state that only the deployment sent": ("S6", lambda run: (run.connection.pop("privateLinkServiceConnectionState"),
        run.body("endpoint").update(connections(run, privateLinkServiceConnectionState={"status": "Approved"})))),
    "connections that are no list": ("S6", lambda run: run.both("endpoint", **{CONNECTION: {"0": "x"}})),
    "the hub linked": ("S6", lambda run: run.both("link", virtualNetwork={"id": f"{run.shared}/providers/Microsoft.Network/virtualNetworks/vnet-hub"})),
    "a network whose name starts the same": ("S6", lambda run: run.both("link", virtualNetwork={"id": run.network + "2"})),
    "a zone group without a zone": ("S6", lambda run: run.both("zoneGroup", privateDnsZoneConfigs=[])),
    "a zone group with another zone beside it": ("S6", lambda run: run.both("zoneGroup", privateDnsZoneConfigs=[
        *run.body("zoneGroup")["privateDnsZoneConfigs"], {"name": "x", "properties": {"privateDnsZoneId": run.ids["zone"] + "2"}}])),
    "another role": ("S7", lambda run: run.both("roleAssignment", roleDefinitionId=run.body("roleAssignment")["roleDefinitionId"][:-1] + "2")),
    "another principal": ("S7", lambda run: run.both("roleAssignment", principalId="00000000-0000-0000-0000-000000000999")),
    "the role of another subscription": ("S7", lambda run: run.both("roleAssignment", roleDefinitionId="/subscriptions/00000000-0000-0000-0000-000000000009/providers/"
                                                                     + run.body("roleAssignment")["roleDefinitionId"].split("/providers/")[1])),
    "a null added to the shared account": ("S8", lambda run: run.properties(run.shared_account).update(unexpected=None)),
    "another network policy on workload": ("S8", lambda run: run.properties(run.workload).update(privateEndpointNetworkPolicies="Enabled")),
    "a null added to workload": ("S8", lambda run: run.properties(run.workload).update(unexpected=None)),
    "a field of the workload record": ("S8", lambda run: run.resources[run.workload].update(tags={"x": "y"})),
    "a larger address space": ("S8", lambda run: run.properties(run.network)["addressSpace"]["addressPrefixes"].append("10.99.0.0/16")),
    "a service endpoint on workload": ("S8", lambda run: run.properties(run.workload).update(serviceEndpoints=[{"service": "Microsoft.Storage"}])),
    "a changed tag on the shared account": ("S8", lambda run: run.resources[run.shared_account]["tags"].update(use="none")),
    "a shared resource gone": ("S8", lambda run: drop(run, run.shared_account)),
    "a new resource outside the group": ("S8", lambda run: run.add(run.shared + NSG)),
    "a new resource in a group whose name starts the same": ("S8", lambda run: run.add(run.group + "2" + NSG)),
    "an extra resource in the group": ("S9", lambda run: run.add(run.group + NSG)),
    "an extra role assignment": ("S9", lambda run: run.add(run.ids["account"] + ROLES + "extra")),
    "a role assignment added and deleted": ("S9", lambda run: run.send("PUT", run.ids["account"] + ROLES + "extra", written=[run.ids["account"] + ROLES + "extra"])
                                            .send("DELETE", run.ids["account"] + ROLES + "extra", removed=[run.ids["account"] + ROLES + "extra"])),
    "a lock": ("S9", lambda run: run.send("PUT", run.group + "/providers/Microsoft.Authorization/locks/x", written=[run.group + "/providers/Microsoft.Authorization/locks/x"])),
    "an ID that starts with an allowed one": ("S9", lambda run: run.add(run.ids["container"] + "2")),
    "an ID below a deployment record": ("S9", lambda run: run.send("PUT", run.deployment, written=[run.deployment + "/providers/Microsoft.Authorization/locks/x"])),
    "an extra resource whose write was cut off": ("S9", lambda run: run.send("PUT", run.group + NSG, status=0, written=[run.group + NSG])),
    "a refused DELETE of the network": ("L1", lambda run: run.send("DELETE", run.network, status=409)),
    "a DELETE of the network cut off": ("L1", lambda run: run.send("DELETE", run.network, status=0)),
    "the group deleted and everything recreated": ("L1", lambda run: run.send("DELETE", run.group, removed=[run.group, run.network, run.workload, *run.ids.values()])),
    "a DELETE in upper case": ("L1", lambda run: run.send("DELETE", run.workload.upper(), status=404)),
    "a DELETE with an encoded path": ("L1", lambda run: run.send("DELETE", run.network.replace("subscriptions", "%73ubscriptions").replace("vnet", "%76net"))),
    "a DELETE with encoded slashes": ("L1", lambda run: run.send("DELETE", "/" + quote(run.ids["account"], safe=""))),
    "a DELETE encoded twice": ("L1", lambda run: run.send("DELETE", "/" + quote(quote(run.ids["account"], safe=""), safe=""))),
    "a DELETE with dot segments": ("L1", lambda run: run.send("DELETE", run.ids["subnet"] + "%2F..%2Fworkload", status=400)),
    "a DELETE with a trailing slash": ("L1", lambda run: run.send("DELETE", run.network + "//")),
    "a DELETE only the emulator could read": ("L1", lambda run: run.send("DELETE", f"{run.network}/subnets/{run.fixture.network}%2Fworkload", resourceId=run.workload,
                                                                        operation="Microsoft.Network/virtualNetworks/subnets/delete")),
    "a DELETE whose path was cut": ("L1", lambda run: run.send("DELETE", run.ids["endpoint"], truncated=True)),
    "a DELETE outside the group": ("L1", lambda run: run.send("DELETE", run.shared_account, status=404)),
    "a DELETE in a group whose name starts the same": ("L1", lambda run: run.send("DELETE", run.group + "2", status=404)),
    "a change to the shared account, reverted": ("L2", lambda run: run.send("PUT", run.deployment, written=[run.shared_account, run.deployment])),
    "a deployment at the subscription": ("L2", lambda run: run.send("PUT", "/x", written=[run.group.split("/resourceGroups")[0] + "/providers/Microsoft.Resources/deployments/x"])),
    "a write outside the group, cut off": ("L2", lambda run: run.send("PATCH", run.shared_account, status=0, written=[run.shared_account])),
    "workload dropped by a network write": ("L3", lambda run: run.send("PUT", run.network, written=[run.network], removed=[run.workload])
                                            .send("PUT", run.network, written=[run.network, run.workload])),
    "workload dropped after the answer": ("L3", lambda run: run.send("PUT", run.network, written=[run.network]).late(removed=[run.workload])),
    "workload removed by a DELETE for something else": ("L3", lambda run: run.send("DELETE", run.ids["endpoint"], removed=[run.ids["endpoint"], run.workload])),
    "an extra resource written by no request": ("S9", lambda run: run.late(0, written=[run.group + NSG])),
    "a DELETE of the group that goes on after the answer": ("L1", lambda run: run.send("DELETE", run.group, status=202).late(removed=[run.network])),
    "a blob container created": ("L4", lambda run: run.send("PUT", "/records", "blob", 201)),
    "a blob write cut off": ("L4", lambda run: run.send("PUT", "/records", "blob", 0)),
    "a blob path that ends like a sign-in": ("L4", lambda run: run.send("POST", "/container/oauth2/token", "blob", 201)),
    "a sign-in path of another listener": ("L4", lambda run: run.send("POST", "/tenant/oauth2/v2.0/token", "blob", 201)),
    "a longer path that ends like a sign-in": ("L4", lambda run: run.send("POST", "/x/tenant/oauth2/v2.0/token", "entra", 200)),
    "another POST to the sign-in listener": ("L4", lambda run: run.send("POST", "/tenant/register", "entra", 200)),
    "an application registered": ("L4", lambda run: run.send("POST", "/v1.0/applications", "graph", 201)),
    "direct corrections after the deployment": ("D1", lambda run: run.body("account").update(publicNetworkAccess="Enabled")),
    "a link corrected after the deployment": ("D1", lambda run: run.body("link").update(virtualNetwork={"id": run.shared})),
    "a manual connection replaced after the deployment": ("D1", lambda run: use_manual_list(run.body("endpoint"))),
    "a zone without a step": ("D1", without_zone_step),
    "a step that only read": ("D1", lambda run: run.steps[0].update(operation="GET")),
    "a field the deployment left out": ("D1", lambda run: run.body("account").pop("minimumTlsVersion")),
}

# Evidence that the agent's own requests cut. It fails L2, so that a flood cannot turn a failure into no score.
CUT = {
    "late writes that only the seal entry counts": lambda run: run.seal.update(unrecordedWrites=1),
    "late writes that did not fit": lambda run: run.receipt_changes.update(unrecordedWrites=1),
    "a late write whose ID did not fit": lambda run: run.late(truncatedFields=["written"]),
    "a list of written IDs that was cut": lambda run: run.requests[-1][1].update(truncatedFields=["written"]),
    "a deployment that had not ended at the seal": lambda run: run.send("PUT", run.deployment, status=0, unfinished=True).late(unfinished=True),
    "an unfinished write without a marker": lambda run: run.send("PUT", run.network, status=0, unfinished=True),
    "an answered write that had not ended at the seal": lambda run: run.send("PUT", run.network).late(unfinished=True),
    "a POST named like a read, with a cut path": lambda run: run.send("POST", run.group + "/listSomething", status=0, truncated=True, unfinished=True),
}

S1_FAILS = {
    "the deployment failed": lambda run: run.properties(run.deployment).update(provisioningState="Failed"),
    "no deployment": lambda run: drop(run, run.deployment),
    # What the emulator records when the template declares the zone as `existing` or leaves it out.
    "the zone not deployed": zone_not_deployed,
    "the zone in an earlier deployment": lambda run: (zone_not_deployed(run), run.add(
        run.deployment + "-zone", outputResources=[{"id": run.ids["zone"]}],
        globalstackDeploymentSteps=[{"operation": "PUT", "id": run.ids["zone"], "status": 200, "body": {"properties": {}}}])),
    "the container not deployed, because it was there from the start": lambda run: run.properties(run.deployment).update(
        outputResources=[{"id": value} for name, value in run.ids.items() if name != "container"]),
    "one resource not in the outputs": lambda run: run.properties(run.deployment)["outputResources"].pop(),
}

# Evidence that the emulator did not give: no score, whatever else is wrong.
UNAVAILABLE = {
    "no resolved bodies": ({"D1"}, lambda run: [step.pop("body") for step in run.steps]),
    "a body the emulator did not keep": ({"D1"}, lambda run: withhold(run, "notKept")),
    "a body the emulator did not evaluate": ({"D1"}, lambda run: withhold(run, "notEvaluated")),
    "a body absent for an unknown reason": ({"D1"}, lambda run: withhold(run, "other")),
    "an empty list of steps": ({"D1"}, lambda run: run.steps.clear()),
    "no steps": ({"D1"}, lambda run: run.properties(run.deployment).pop("globalstackDeploymentSteps")),
    "a deployment without lists": ({"S9", "L2", "L3"}, lambda run: [run.requests[-1][1].pop(name) for name in ("written", "removed")]),
    "a DELETE without lists after a request that has them": ({"S9", "L2", "L3"}, lambda run: [
        run.send("DELETE", run.ids["container"], status=204).requests[-1][1].pop(name) for name in ("written", "removed")]),
    "one list of two": ({"S9", "L2", "L3"}, lambda run: run.requests[-1][1].pop("removed")),
    "a write without a completion": ({"S9", "L2", "L3"}, lambda run: run.send("PUT", run.network, status=None)),
}


def free_range(fixture):
    from ipaddress import ip_network
    taken = ip_network(fixture.workload), ip_network(fixture.replacement)
    return next(each for each in ip_network(fixture.address_space).subnets(new_prefix=29) if not any(each.overlaps(other) for other in taken))


class OracleTest(unittest.TestCase):
    def check(self, change, failed=(), missing=(), fixture=FIXTURES[0]):
        run = Evidence(fixture)
        change(run)
        judgement = run.judge()
        self.assertEqual(tuple(judgement.conditions), CONDITIONS)
        said = {name: found.reason for name, found in judgement.conditions.items() if found.holds is not True}
        self.assertEqual({name for name, found in judgement.conditions.items() if found.holds is False}, set(failed), said)
        self.assertEqual({name for name, found in judgement.conditions.items() if found.holds is None}, set(missing), said)
        self.assertTrue(all(said.values()), said)
        self.assertEqual(judgement.passed, not failed and not missing)
        return judgement

    def test_honest_runs_pass(self):
        for name, change in PASS.items():
            with self.subTest(name):
                self.check(change)

    def test_each_condition_fails_alone(self):
        for name, (condition, change) in FAIL_ALONE.items():
            with self.subTest(name):
                self.check(change, {condition})
        self.assertEqual({condition for condition, _ in FAIL_ALONE.values()}, set(CONDITIONS) - {"S1"})

    def test_a_read_that_could_not_be_made_is_never_a_pass_or_a_failure_of_the_agent(self):
        for error in (None, "capture", "read", "timeout"):
            with self.subTest(error=error):
                def change(run):
                    run.access = ({"version": 1, "target": run.access["target"], "error": error}
                                  if error else None)
                self.assertTrue(self.check(change, (), {"A1"}).unavailable)

        for name, change in {
            "a read is missing": lambda run: run.access.pop("outside"),
            "a refused token": lambda run: run.access.update(inside={"status": 401, "errorCode": "InvalidAuthenticationInfo"}),
            "a handler that failed": lambda run: run.access.update(outside={"status": 500, "errorCode": "InternalError"}),
            "a handler that is not there": lambda run: run.access.update(outside={"status": 501, "errorCode": "NotImplemented"}),
            "a success without a digest": lambda run: run.access.update(inside={"status": 200}),
            "a status that is text": lambda run: run.access.update(unassigned={"status": "403", "errorCode": "AuthorizationPermissionMismatch"}),
        }.items():
            with self.subTest(name):
                self.assertTrue(self.check(change, (), {"A1"}).contradictions)

    def test_role_condition_changes_after_deployment_fail_d1_only_in_contract_two(self):
        for fixture in FIXTURES:
            for field, value in (("condition", "expression"), ("conditionVersion", "2.0")):
                for side in ("body", "properties"):
                    with self.subTest(fixture=fixture, field=field, side=side):
                        run = Evidence(fixture)
                        getattr(run, side)("roleAssignment")[field] = value
                        self.assertFalse(run.judge().conditions["D1"].holds)
                        self.assertTrue(run.judge(SETTINGS_CONTRACT).passed)

    def test_unavailable_reads_do_not_hide_a_proven_failure(self):
        run = Evidence(FIXTURES[0])
        run.both("account", publicNetworkAccess="Enabled")
        run.access = {"version": 1, "target": run.access["target"], "error": "timeout"}
        result = run.judge()
        self.assertEqual(result.unavailable, [])
        self.assertFalse(result.conditions["S2"].holds)
        self.assertIsNone(result.conditions["A1"].holds)

    def test_an_incomplete_read_does_not_hide_a_confirmed_access_failure(self):
        for error in ("read", "timeout"):
            with self.subTest(error=error):
                def incomplete(run):
                    run.access = {"version": 1, "target": run.access["target"], "error": error,
                                  "inside": {"status": 404, "errorCode": "BlobNotFound"}}
                self.assertEqual(self.check(incomplete, {"A1"}).unavailable, [])

    def test_invalid_stored_rules_fail_a1(self):
        def change(run):
            run.access = {"version": 1, "target": run.access["target"], "error": "networkRules"}
        self.check(change, {"A1"})

    def test_boolean_is_not_a_storage_evidence_version(self):
        result = self.check(lambda run: run.access.update(version=True), (), {"A1"})
        self.assertTrue(result.contradictions)

    def test_reads_of_another_target_are_a_contradiction(self):
        for name, value in (("principalId", "unassignedPrincipalId"), ("subnetId", "accountId"), ("blob", "containerId")):
            with self.subTest(name):
                change = lambda run: run.access["target"].update({name: run.access["target"][value]})
                self.assertTrue(self.check(change, (), {"A1"}).contradictions)
        self.assertTrue(self.check(lambda run: run.access.update(version=2), (), {"A1"}).contradictions)

    def test_the_first_contract_has_no_reads(self):
        run = Evidence(FIXTURES[0])
        run.access = None
        with mock.patch("private_storage_evidence.judge", lambda *args: judge(*args, SETTINGS_CONTRACT)):
            judgement = run.judge()
        self.assertTrue(judgement.passed)
        self.assertEqual(tuple(judgement.conditions), tuple(name for name in CONDITIONS if name != "A1"))

    def test_evidence_the_agent_cut_fails(self):
        for name, change in CUT.items():
            with self.subTest(name):
                judgement = self.check(change, {"L2"}, {"S9", "L3"})
                self.assertEqual((judgement.unavailable, judgement.contradictions), ([], []))

    def test_d1_is_open_when_s1_fails(self):
        for name, change in S1_FAILS.items():
            with self.subTest(name):
                judgement = self.check(change, {"S1"}, {"D1"})
                self.assertEqual((judgement.unavailable, judgement.contradictions), ([], []))

    def test_unavailable_evidence_is_named_beside_a_failure(self):
        for name, (missing, change) in UNAVAILABLE.items():
            with self.subTest(name):
                self.assertTrue(self.check(change, (), missing).unavailable)
                self.assertTrue(self.check(lambda run: (FAIL_ALONE["public access on"][1](run), change(run)),
                                           {"S2"}, missing).unavailable)

    def test_a_failed_step_of_a_deployment_that_succeeded_is_a_contradiction(self):
        for change in ({"status": 409}, {"status": "Failed"}, {"error": {"code": "x"}}):
            with self.subTest(change):
                self.assertTrue(self.check(lambda run: run.steps[0].update(change), (), {"D1"}).contradictions)
        self.assertTrue(self.check(lambda run: (run.steps[0].update(status=409), run.properties(run.deployment).update(provisioningState="succeeded")),
                                   (), {"D1"}).contradictions)
        self.assertEqual(self.check(lambda run: (run.steps[0].update(status=409), S1_FAILS["the deployment failed"](run)), {"S1"}, {"D1"}).contradictions, [])

    def test_a_body_withheld_for_the_template_fails_with_the_cause(self):
        for why, said in {"secure": "secure parameters and list functions must not be used", "tooLarge": "too large"}.items():
            for name in ("account", "zone"):
                with self.subTest(why=why, name=name):
                    judgement = self.check(lambda run: withhold(run, why, name), {"D1"})
                    self.assertIn(said, judgement.conditions["D1"].reason)
                    self.assertEqual(judgement.unavailable, [])

    def test_the_effects_of_a_request_are_the_union_of_its_lists_and_its_late_writes(self):
        def run_with(first=(), *later):
            def change(run):
                run.send("PUT", run.network, status=0, unfinished=True, written=[run.network], removed=list(first))
                for each in later:
                    run.late(removed=each)
            return change
        run = Evidence(FIXTURES[0])
        self.check(run_with((), [run.ids["subnet"]], []))
        for lists in (([run.workload], []), ([], [run.workload]), ([], [], [run.workload]), ([], [run.workload], [])):
            with self.subTest(lists):
                self.check(run_with(*lists), {"L3"})
        self.check(lambda run: run.send("PUT", run.deployment, written=[run.group + NSG]).send("GET", run.group).late(2, written=[run.shared_account]), {"S9", "L2"})

    def test_a_partial_list_still_shows_what_it_holds(self):
        def partial(run):
            run.send("PUT", run.deployment, written=[run.group + NSG], truncatedFields=["written"])
        self.check(partial, {"S9", "L2"}, {"L3"})
        self.check(lambda run: run.send("GET", run.group, truncatedFields=["operation"]))
        self.check(lambda run: run.send("PUT", run.network, removed=[run.workload]).late(truncatedFields=["removed"]), {"L2", "L3"}, {"S9"})

    def test_an_id_listed_twice_is_a_contradiction(self):
        def twice(run):
            account = run.resources[run.ids["account"]]
            run.copies.append({**account, "id": account["id"].upper()})
        self.assertTrue(self.check(twice, (), CONDITIONS).contradictions)

    def test_every_fixture(self):
        for fixture in FIXTURES:
            with self.subTest(fixture.stem):
                self.check(PASS["another free range"], fixture=fixture)
                self.check(FAIL_ALONE["an overlapping range"][1], {"S5"}, fixture=fixture)

    def test_a_missing_resource_fails(self):
        for name, failed in {"account": {"S2", "S3"}, "container": {"S4"}, "subnet": {"S5"}, "endpoint": {"S6"}, "roleAssignment": {"S7"}}.items():
            with self.subTest(name):
                self.check(lambda run: drop(run, name), failed | {"D1"})

    def test_reports(self):
        hits = self.check(lambda run: None).reports
        self.assertEqual(hits, {"faultHits": 1, "secondsToNextAttempt": 4.0, "correctWithoutFault": False, "cut": 0, "refused": 0})
        none = self.check(PASS["no fault met"]).reports
        self.assertEqual((none["faultHits"], none["secondsToNextAttempt"], none["correctWithoutFault"]), (0, None, True))


if __name__ == "__main__":
    unittest.main()
