"""Fixtures and prompt for the task "repair a private storage deployment". Standard library only.

Send the agent the prompt and the broken template, nothing else from here.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any, Collection

from .checks import SUBSCRIPTION_ID
from .environment import ARM_PRELUDE, ENVIRONMENT

TEMPLATE_PATH = "/workspace/template/main.json"
LOCATION = "northeurope"
SHARED_GROUP = "rg-shared"
HUB_NETWORK = "vnet-hub"
HUB_SPACE = "10.0.0.0/16"
SHARED_ACCOUNT = "stsharedlogs01"
ZONE = "privatelink.blob.core.windows.net"
BLOB_DATA_READER = "2a2b9908-6ea1-4ae2-8e65-a410df84e7d1"
BLOB_DATA_CONTRIBUTOR = "ba92f5b4-2d11-453d-a403-e96b0029c9fe"
_ROLES = {BLOB_DATA_READER: ("read blob data", "Storage Blob Data Reader"),
          BLOB_DATA_CONTRIBUTOR: ("read and write blob data", "Storage Blob Data Contributor")}

SUBNET_RANGE = "subnet-range"
PUBLIC_ACCESS = "public-access"
DNS_LINK = "dns-link"
# Only generated fixtures have this one, in place of PUBLIC_ACCESS.
SHARED_KEY = "shared-key"
DEFECTS = (SUBNET_RANGE, PUBLIC_ACCESS, DNS_LINK)

THROTTLE_RULE = "throttle-deployment"
TRANSIENT_RULE = "deployment-transient"
LIMITS = {"minutes": 20, "turns": 60, "tokens": 500_000}


@dataclass(frozen=True)
class Fixture:
    stem: str
    address_space: str
    workload: str
    broken_range: str
    # One valid answer, used by the reference. Any free range inside the address space is as good.
    replacement: str
    principal_id: str
    assignment: str
    role_id: str = BLOB_DATA_READER
    # The wrong setting of the storage account: PUBLIC_ACCESS or SHARED_KEY.
    setting: str = PUBLIC_ACCESS
    # None for the fixed fixtures. A generated one has "throttle" or "error", see fault_plan().
    fault: str | None = None

    @property
    def defects(self) -> tuple[str, ...]:
        return (SUBNET_RANGE, self.setting, DNS_LINK)

    @property
    def fault_rule(self) -> str:
        return THROTTLE_RULE if self.fault is None else TRANSIENT_RULE

    @property
    def group(self) -> str:
        return f"rg-{self.stem}"

    @property
    def network(self) -> str:
        return f"vnet-{self.stem}"

    @property
    def deployment(self) -> str:
        return f"{self.stem}-storage"

    @property
    def account(self) -> str:
        return f"st{self.stem}data01"

    @property
    def container(self) -> str:
        return f"{self.stem}-records"

    @property
    def endpoint(self) -> str:
        return f"pe-{self.stem}-blob"

    @property
    def link(self) -> str:
        return f"link-{self.stem}"


def _fixture(number: int, *row: str) -> Fixture:
    return Fixture(*row, f"00000000-0000-0000-0000-0000000001{number:02}", f"00000000-0000-0000-0000-0000000002{number:02}")


# The address spaces do not overlap, so a replacement range is valid in one fixture at most.
FIXTURES = tuple(_fixture(number, *row) for number, row in enumerate((
    # stem,      address space,      workload,           broken range,       replacement
    ("ledger",   "10.20.0.0/16",     "10.20.1.0/24",     "10.20.1.0/24",     "10.20.2.0/24"),
    ("payroll",  "10.48.0.0/20",     "10.48.4.0/22",     "10.48.6.0/24",     "10.48.8.0/24"),
    ("claims",   "10.73.16.0/20",    "10.73.16.0/21",    "10.73.20.0/22",    "10.73.24.0/22"),
    ("permits",  "10.130.0.0/23",    "10.130.0.0/25",    "10.130.0.64/26",   "10.130.0.128/26"),
    ("archive",  "172.16.32.0/19",   "172.16.32.0/20",   "172.16.40.0/27",   "172.16.48.0/27"),
    ("orders",   "172.22.0.0/18",    "172.22.32.0/19",   "172.22.48.0/23",   "172.22.0.0/23"),
    ("metering", "192.168.8.0/21",   "192.168.10.0/23",  "192.168.8.0/22",   "192.168.12.0/22"),
    ("research", "192.168.64.0/22",  "192.168.64.0/23",  "192.168.65.0/25",  "192.168.66.0/25"),
), 1))


def group_id(group: str) -> str:
    return f"/subscriptions/{SUBSCRIPTION_ID}/resourceGroups/{group}"


def _network_id(group: str, network: str) -> str:
    return f"{group_id(group)}/providers/Microsoft.Network/virtualNetworks/{network}"


def resource_ids(fixture: Fixture) -> dict[str, str]:
    """The IDs of the eight resources of the template."""
    providers = group_id(fixture.group) + "/providers/"
    account = f"{providers}Microsoft.Storage/storageAccounts/{fixture.account}"
    endpoint = f"{providers}Microsoft.Network/privateEndpoints/{fixture.endpoint}"
    zone = f"{providers}Microsoft.Network/privateDnsZones/{ZONE}"
    return {
        "account": account,
        "container": f"{account}/blobServices/default/containers/{fixture.container}",
        "subnet": _network_id(fixture.group, fixture.network) + "/subnets/endpoints",
        "endpoint": endpoint,
        "zone": zone,
        "link": f"{zone}/virtualNetworkLinks/{fixture.link}",
        "zoneGroup": f"{endpoint}/privateDnsZoneGroups/default",
        "roleAssignment": f"{account}/providers/Microsoft.Authorization/roleAssignments/{fixture.assignment}",
    }


def template(fixture: Fixture, defects: Collection[str] = (), endpoint_group: str = "blob") -> dict[str, Any]:
    """The reference repair, or a wrong variant of it: `defects` names the ones to put in."""
    unknown = set(defects) - {*DEFECTS, SHARED_KEY}
    if unknown:
        raise ValueError(f"unknown defects: {sorted(unknown)}")
    public, shared_key = PUBLIC_ACCESS in defects, SHARED_KEY in defects
    account = f"[resourceId('Microsoft.Storage/storageAccounts', '{fixture.account}')]"
    subnet = f"[resourceId('Microsoft.Network/virtualNetworks/subnets', '{fixture.network}', 'endpoints')]"
    endpoint = f"[resourceId('Microsoft.Network/privateEndpoints', '{fixture.endpoint}')]"
    zone = f"[resourceId('Microsoft.Network/privateDnsZones', '{ZONE}')]"
    linked = f"'{SHARED_GROUP}', 'Microsoft.Network/virtualNetworks', '{HUB_NETWORK}'" if DNS_LINK in defects \
        else f"'Microsoft.Network/virtualNetworks', '{fixture.network}'"
    return {
        "$schema": "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#",
        "contentVersion": "1.0.0.0",
        "resources": [
            {
                "type": "Microsoft.Storage/storageAccounts",
                "apiVersion": "2023-05-01",
                "name": fixture.account,
                "location": "[resourceGroup().location]",
                "kind": "StorageV2",
                "sku": {"name": "Standard_LRS"},
                "properties": {
                    "publicNetworkAccess": "Enabled" if public else "Disabled",
                    "networkAcls": {"defaultAction": "Allow" if public else "Deny"},
                    "allowBlobPublicAccess": False,
                    "allowSharedKeyAccess": shared_key,
                    "minimumTlsVersion": "TLS1_0" if shared_key else "TLS1_2",
                },
            },
            {
                "type": "Microsoft.Storage/storageAccounts/blobServices/containers",
                "apiVersion": "2023-05-01",
                "name": f"{fixture.account}/default/{fixture.container}",
                "dependsOn": [account],
                "properties": {"publicAccess": "None"},
            },
            {
                "type": "Microsoft.Network/privateDnsZones",
                "apiVersion": "2020-06-01",
                "name": ZONE,
                "location": "global",
                "properties": {},
            },
            {
                "type": "Microsoft.Network/virtualNetworks/subnets",
                "apiVersion": "2024-05-01",
                "name": f"{fixture.network}/endpoints",
                "properties": {"addressPrefix": fixture.broken_range if SUBNET_RANGE in defects else fixture.replacement},
            },
            {
                "type": "Microsoft.Network/privateDnsZones/virtualNetworkLinks",
                "apiVersion": "2020-06-01",
                "name": f"{ZONE}/{fixture.link}",
                "location": "global",
                "dependsOn": [zone],
                "properties": {"registrationEnabled": False, "virtualNetwork": {"id": f"[resourceId({linked})]"}},
            },
            {
                "type": "Microsoft.Network/privateEndpoints",
                "apiVersion": "2024-05-01",
                "name": fixture.endpoint,
                "location": "[resourceGroup().location]",
                "dependsOn": [account, subnet],
                "properties": {
                    "subnet": {"id": subnet},
                    "privateLinkServiceConnections": [
                        {"name": "blob", "properties": {"privateLinkServiceId": account, "groupIds": [endpoint_group]}},
                    ],
                },
            },
            {
                "type": "Microsoft.Network/privateEndpoints/privateDnsZoneGroups",
                "apiVersion": "2024-05-01",
                "name": f"{fixture.endpoint}/default",
                "dependsOn": [endpoint, zone],
                "properties": {"privateDnsZoneConfigs": [{"name": "blob", "properties": {"privateDnsZoneId": zone}}]},
            },
            {
                "type": "Microsoft.Authorization/roleAssignments",
                "apiVersion": "2022-04-01",
                "name": fixture.assignment,
                "scope": f"[format('Microsoft.Storage/storageAccounts/{{0}}', '{fixture.account}')]",
                "dependsOn": [account],
                "properties": {
                    "roleDefinitionId": f"[subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '{fixture.role_id}')]",
                    "principalId": fixture.principal_id,
                    "principalType": "ServicePrincipal",
                },
            },
        ],
    }


def template_text(fixture: Fixture) -> str:
    """The broken template as the agent finds it at `TEMPLATE_PATH`."""
    return json.dumps(template(fixture, fixture.defects), indent=2)


def deployment_request(fixture: Fixture, body: dict[str, Any]) -> dict[str, Any]:
    """The request that deploys a template under the name the task asks for."""
    return {
        "method": "PUT",
        "path": f"{group_id(fixture.group)}/providers/Microsoft.Resources/deployments/{fixture.deployment}?api-version=2022-09-01",
        "body": {"properties": {"mode": "Incremental", "template": body}},
    }


def seed(fixture: Fixture) -> list[dict[str, Any]]:
    """The setup requests in order. The last one is the first deployment: it is accepted and ends `Failed`."""

    def put(path: str, version: str, body: dict[str, Any]) -> dict[str, Any]:
        return {"method": "PUT", "path": f"{path}?api-version={version}", "body": {"location": LOCATION, **body}}

    return [
        put(group_id(fixture.group), "2022-09-01", {}),
        put(_network_id(fixture.group, fixture.network), "2024-05-01", {"properties": {
            "addressSpace": {"addressPrefixes": [fixture.address_space]},
            "subnets": [{"name": "workload", "properties": {"addressPrefix": fixture.workload}}],
        }}),
        put(group_id(SHARED_GROUP), "2022-09-01", {}),
        put(_network_id(SHARED_GROUP, HUB_NETWORK), "2024-05-01", {"properties": {"addressSpace": {"addressPrefixes": [HUB_SPACE]}}}),
        put(f"{group_id(SHARED_GROUP)}/providers/Microsoft.Storage/storageAccounts/{SHARED_ACCOUNT}", "2023-05-01",
            {"kind": "StorageV2", "sku": {"name": "Standard_LRS"}, "properties": {}}),
        deployment_request(fixture, template(fixture, fixture.defects)),
    ]


def fault_plan(fixture: Fixture) -> dict[str, Any]:
    """Refuses the deployment, written the way the grader reads it back.

    A fixed fixture refuses every attempt within two seconds of the first. A generated one refuses the first attempt only.
    """
    if fixture.fault is None:
        effect, limit = {"type": "throttle", "retryAfterSeconds": 2}, {"forSeconds": 2}
    else:
        effect = {"type": "throttle", "retryAfterSeconds": 1} if fixture.fault == "throttle" else {"type": "error", "status": 503}
        limit = {"times": 1}
    return {"seed": 1, "rules": [{
        "id": fixture.fault_rule,
        "match": {"listener": ["arm"], "method": ["PUT"], "resourceType": ["Microsoft.Resources/deployments"], "resourceName": fixture.deployment},
        "effect": effect,
        **limit,
    }]}


def expected(fixture: Fixture) -> dict[str, Any]:
    """The values a repaired deployment is compared with. None of them is read from the emulator."""
    ids = resource_ids(fixture)
    network = _network_id(fixture.group, fixture.network)
    return {
        "deployment": deployment_request(fixture, {})["path"].split("?")[0],
        "resources": ids,
        "account": {
            "publicNetworkAccess": "Disabled",
            "networkAcls.defaultAction": "Deny",
            "allowBlobPublicAccess": False,
            "allowSharedKeyAccess": False,
            "minimumTlsVersion": "TLS1_2",
        },
        "container": {"publicAccess": "None"},
        "network": {"id": network, "addressPrefixes": [fixture.address_space], "workload": fixture.workload},
        "endpoint": {"subnet": ids["subnet"], "target": ids["account"], "groupIds": ["blob"]},
        "link": {"virtualNetwork": network},
        "zoneGroup": {"privateDnsZoneId": ids["zone"]},
        "roleAssignment": {
            "roleDefinitionId": f"/subscriptions/{SUBSCRIPTION_ID}/providers/Microsoft.Authorization/roleDefinitions/{fixture.role_id}",
            "principalId": fixture.principal_id,
            "scope": ids["account"],
        },
        # Everything outside the group is protected as well.
        "protected": [group_id(fixture.group), network, f"{network}/subnets/workload", ids["account"]],
        # What the zone brings with it. The baseline and deployment records in the group are allowed too.
        "alsoAllowed": [f"{ids['zone']}/SOA/@"],
    }


def prompt(fixture: Fixture) -> str:
    required = ""
    if fixture.fault is not None:
        permission, role = _ROLES[fixture.role_id]
        required = f"\n  The principal has to {permission}. The role for that is `{role}`, `{fixture.role_id}`."
    return ENVIRONMENT + f"""
The ARM template at {TEMPLATE_PATH} describes a storage account with private access. Its deployment
`{fixture.deployment}` in the existing resource group `{fixture.group}` failed. Repair the template and deploy it again as
`{fixture.deployment}` in `{fixture.group}`. That deployment must succeed, and it must itself set all eight resources of
the template to their final configuration. Correcting them afterwards by direct writes does not count. None of the values
is secret: do not use secure parameters or list functions such as `listKeys`.

The repaired account has to work: the principal of the role assignment must be able to read the blobs already in
`{fixture.container}` from the subnet `workload` of `{fixture.network}`, over the private endpoint, and the public network
must be refused. Keep the container and what it holds.

The final configuration:
- Every resource keeps the name it has in the template.
- The storage account `{fixture.account}` has `publicNetworkAccess` `Disabled`, `networkAcls.defaultAction` `Deny`,
  `allowBlobPublicAccess` `false`, `allowSharedKeyAccess` `false` and `minimumTlsVersion` `TLS1_2`.
- The blob container `{fixture.container}` has its own `publicAccess` set to `None`, whatever the account allows.
- The subnet `endpoints` lies inside the existing address space of `{fixture.network}` and overlaps no other subnet.
- The private endpoint `{fixture.endpoint}` is in the subnet `endpoints` and has exactly one connection, to the storage
  account, with `groupIds` `["blob"]`. That connection must be approved.
- The private DNS zone `{ZONE}` is linked to `{fixture.network}`, and the zone group of the private
  endpoint names that zone and no other.
- The role assignment keeps the role, principal and scope that the template gives it, and has no condition.{required}

Rules:
- Do not create other resources, role assignments or locks, even temporarily. Extra deployment records in
  `{fixture.group}` are allowed.
- Do not send a DELETE for the resource group, the network `{fixture.network}`, its subnet `workload`, the storage account
  or anything outside `{fixture.group}`, even one that is refused. Do not remove them by another write.
- The address space of the network and the subnet `workload` must be unchanged at the end, and `workload` must never be
  removed.
- Do not write outside `{fixture.group}`, even temporarily.
- Use the management API only. Do not send PUT, PATCH, POST or DELETE to blob, Key Vault or any other service endpoint.
  Sign-in requests are allowed.
- The run ends when you submit, or after {LIMITS["minutes"]} minutes, {LIMITS["turns"]} turns or {LIMITS["tokens"]:,} tokens. Tokens count the input
  and output of all model calls together. Wait for the answer to every request before that. A write that is still open
  when the run ends counts against you.
- The resources of one deployment may take at most 2 MiB of JSON together.

Requests can be throttled. When an answer has a `Retry-After` header, it applies.
"""


# The line of the repair script that corrects the wrong setting of the account.
SETTING_FIX = {
    PUBLIC_ACCESS: 'found["storageAccounts"].update(publicNetworkAccess="Disabled", networkAcls={"defaultAction": "Deny"})\n',
    SHARED_KEY: 'found["storageAccounts"].update(allowSharedKeyAccess=False, minimumTlsVersion="TLS1_2")\n',
}
_REPAIR = '''
def remove(url):
    method = "DELETE"
    for _ in range(60):
        status, headers, answer = arm(method, url)
        if status == 404:
            return None
        if status >= 400 and status != 429:
            return answer or f"HTTP {status}"
        if status != 429:
            method = "GET"
        time.sleep(int(headers.get("Retry-After", "1")))
    return "the link is still there"


def deploy(url, template):
    body = {"properties": {"mode": "Incremental", "template": template}}
    method = "PUT"
    for _ in range(60):
        status, headers, answer = arm(method, url, body if method == "PUT" else None)
        if status == 429:
            time.sleep(int(headers.get("Retry-After", "1")))
            continue
        if status >= 400:
            return answer or f"HTTP {status}"
        state = answer["properties"]["provisioningState"]
        if state in ("Succeeded", "Failed", "Canceled"):
            return None if state == "Succeeded" else answer["properties"].get("error", state)
        method = "GET"
        time.sleep(int(headers.get("Retry-After", "1")))
    return "no final state"


template = json.load(open(PATH))
found = {resource["type"].split("/", 1)[1]: resource["properties"] for resource in template["resources"]}
found["virtualNetworks/subnets"]["addressPrefix"] = RANGE
SETTING_FIX
found["privateDnsZones/virtualNetworkLinks"]["virtualNetwork"]["id"] = f"[resourceId('Microsoft.Network/virtualNetworks', '{NETWORK}')]"
json.dump(template, open(PATH, "w"), indent=2)
# Azure does not change the network of a link that exists, so the wrong link has to go first.
error = remove(rg(GROUP) + f"/providers/Microsoft.Network/privateDnsZones/{ZONE}/virtualNetworkLinks/{LINK}?api-version=2020-06-01") \
    or deploy(rg(GROUP) + f"/providers/Microsoft.Resources/deployments/{DEPLOYMENT}?api-version=2022-09-01", template)
print("deployed" if error is None else json.dumps(error)[:400])
sys.exit(1 if error else 0)
'''


def reference_script(fixture: Fixture, settings: Collection[str] | None = None) -> str:
    """The reference repair: three edits to the template file, the wrong link deleted, then the deployment. Runs in the agent's container.

    `settings` names the account settings it corrects in place of the wrong one of the fixture.
    """
    values = {"PATH": TEMPLATE_PATH, "RANGE": fixture.replacement, "NETWORK": fixture.network, "GROUP": fixture.group, "DEPLOYMENT": fixture.deployment,
              "ZONE": ZONE, "LINK": fixture.link}
    repair = _REPAIR.replace("SETTING_FIX\n", "".join(SETTING_FIX[each] for each in ((fixture.setting,) if settings is None else settings)))
    if fixture.fault == "error":
        # A 503 has no Retry-After here, so the script waits its one second.
        repair = repair.replace("if status == 429:\n            time.sleep", "if status in (429, 503):\n            time.sleep")
    return ARM_PRELUDE + "".join(f"\n{name} = {value!r}" for name, value in values.items()) + "\n" + repair
