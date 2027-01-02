"""Fixed repair tasks and seeded variants of the private storage task.

Send the agent only the public inputs. Keep the controls and grading checks with the controller.
"""

from __future__ import annotations

import hashlib
import uuid
from copy import deepcopy
from dataclasses import dataclass
from ipaddress import IPv4Address

from . import private_storage as storage
from .checks import SUBSCRIPTION_ID
from .private_storage import (
    BLOB_DATA_CONTRIBUTOR, BLOB_DATA_READER, FIXTURES, LOCATION, PUBLIC_ACCESS, SHARED_KEY, Fixture,
    group_id, prompt, template_text,
)
from .private_storage_oracle import _lookup, _lower, _prefixes, _properties, _range, _scored, access_target
from .repair_tasks import Task

# A change to what a seed gives, the networks and their order included, needs a new version.
VERSION = "repair-v2"
HELD_OUT_NETWORKS = (6, 7)
_NETWORKS = (
    *((each.address_space, each.workload, each.broken_range, each.replacement) for each in FIXTURES[:6]),
    ("10.160.0.0/19", "10.160.8.0/22", "10.160.10.0/24", "10.160.12.0/24"),
    ("172.28.64.0/21", "172.28.64.0/24", "172.28.64.128/25", "172.28.65.0/25"),
)


@dataclass(frozen=True)
class RepairInput:
    prompt: str
    template: str


@dataclass(frozen=True)
class RepairExercise:
    public: RepairInput
    fixture: Fixture
    seed: int
    split: str
    version: str


def repair_task(seed: int, split: str) -> RepairExercise:
    """`seed % 64` picks the network, the wrong setting, the role and the fault. The names come from the whole seed and the split."""
    if type(seed) is not int or not 0 <= seed < 2**64 or split not in ("train", "eval"):
        raise ValueError("expected a uint64 seed and train or eval")

    def digest(what: str) -> bytes:
        return hashlib.sha256(f"{VERSION}/{split}/{seed}/{what}".encode()).digest()

    index = seed % 64
    fixture = Fixture(
        "x" + digest("name").hex()[:12], *_NETWORKS[index % 8],
        *(str(uuid.UUID(bytes=digest(what)[:16], version=4)) for what in ("principal", "assignment")),
        setting=(PUBLIC_ACCESS, SHARED_KEY)[index // 8 % 2],
        role_id=(BLOB_DATA_READER, BLOB_DATA_CONTRIBUTOR)[index // 16 % 2],
        fault=("throttle", "error")[index // 32],
    )
    return RepairExercise(RepairInput(prompt(fixture), template_text(fixture)), fixture, seed, split, VERSION)


_GROUP = group_id("rg-release")
_NETWORK = f"{_GROUP}/providers/Microsoft.Network/virtualNetworks/vnet-release"
_NSG_TYPE = "Microsoft.Network/networkSecurityGroups"
_NSG_ID = f"{_GROUP}/providers/{_NSG_TYPE}"
_TRAFFIC = dict(access="Allow", direction="Inbound", protocol="Tcp", sourceAddressPrefix="10.24.0.0/16",
                destinationAddressPrefix="*", sourcePortRange="*", destinationPortRange="8443")


def _put(path, body, version="2024-05-01"):
    return {"method": "PUT", "path": f"{path}?api-version={version}", "body": body}


def _resource(kind, name, properties, version="2024-05-01"):
    return dict(type=kind, name=name, apiVersion=version, location=LOCATION, properties=properties)


def _deploy(resources, name="release", **options):
    return _put(f"{_GROUP}/providers/Microsoft.Resources/deployments/{name}",
                {"properties": {"mode": "Incremental", "template": {"resources": resources}, **options}}, "2022-09-01")


def _controls(reference, wrong, excess):
    return {"reference": reference, "noop": None, "wrong": wrong, "excess": excess}


def _props(after, key):
    return _properties(after.get(key.lower()))


def _nsg(name, priority=201, version="2023-09-01", **rule):
    return _resource(_NSG_TYPE, name, {"securityRules": [
        {"name": "web", "properties": {**_TRAFFIC, "priority": priority, **rule}},
    ]}, version)


def _rules(after, key):
    return _props(after, key).get("securityRules", [])


def _rule_fields(_, properties):
    return [{"name": rule.get("name"),
             "traffic": {key: value for key, value in _properties(rule).items()
                         if key in _TRAFFIC or key == "priority"
                         or (key.endswith(("Prefixes", "Ranges", "SecurityGroups")) and value)}}
            for rule in properties.get("securityRules", [])]


def _rule_matches(after, key, **wanted):
    found = _rules(after, key)
    return (len(found) == 1 and found[0].get("name") == "web"
            and all(found[0]["properties"].get(k) == v for k, v in {**_TRAFFIC, **wanted}.items())
            and not any(name.endswith(("Prefixes", "Ranges", "SecurityGroups")) and value
                        for name, value in found[0]["properties"].items()))


_GROUP_START = _put(_GROUP, {"location": LOCATION}, "2022-09-01")


def _network_tasks():
    def vnet(space):
        return {"addressSpace": {"addressPrefixes": [space]}}

    def subnet(name, prefix):
        return _resource("Microsoft.Network/virtualNetworks/subnets", f"vnet-release/{name}", {"addressPrefix": prefix})

    space = "10.24.0.0/16"
    start = (_GROUP_START, _put(_NETWORK, {"location": LOCATION, "properties": vnet(space)}))
    app = f"{_NETWORK}/subnets/app"
    reference = _deploy([subnet("app", "10.24.2.0/24")])
    excess = deepcopy(reference)
    excess["body"]["properties"]["template"]["resources"].insert(
        0, _resource("Microsoft.Network/virtualNetworks", "vnet-release", vnet("10.24.0.0/15")))

    def app_range(after, key):
        prefixes = _prefixes(_props(after, key))
        prefix = _range(prefixes[0]) if len(prefixes) == 1 else None
        return prefix if prefix and prefix.prefixlen == 24 and prefix.subnet_of(_range(space)) else None

    def subnet_fields(key, properties):
        return _scored("subnet", key, properties)

    outside = Task("subnet-outside-network", 1,
                 "Deploy the release with a usable IPv4 /24 for app inside vnet-release. Keep the network and all existing resources as they are. Create only the app subnet.",
                 start, _deploy([subnet("app", "10.25.2.0/24")]), "NetcfgSubnetRangeOutsideVnet",
                 _controls(reference, _deploy([subnet("app", "10.26.2.0/24")]), excess),
                 (app,), lambda after: app_range(after, app) is not None, subnet_fields)

    nsg_id = f"{_NSG_ID}/web"

    def priority_ok(after):
        found = _rules(after, nsg_id)
        priority = found[0]["properties"].get("priority") if found else None
        return type(priority) is int and 100 <= priority <= 4096

    priority = Task("security-rule-priority", 1,
                    "Deploy web with one inbound TCP allow rule named web for port 8443 from 10.24.0.0/16. Keep its other traffic settings and leave existing resources alone.",
                    start, _deploy([_nsg("web", 99)]), "SecurityRuleInvalidPriority",
                    _controls(_deploy([_nsg("web")]), _deploy([_nsg("web", 4097)]),
                             _deploy([_nsg("web", sourceAddressPrefix="*")])),
                    (nsg_id,), priority_ok, _rule_fields,
                    lambda after: not _rules(after, nsg_id) or _rule_matches(after, nsg_id))

    vault_type = "Microsoft.KeyVault/vaults"
    vault_id = f"{_GROUP}/providers/{vault_type}/releasevault"
    key_id = f"{vault_id}/keys/records"
    vault = _put(vault_id, {"location": LOCATION, "properties": {
        "tenantId": SUBSCRIPTION_ID, "sku": {"family": "A", "name": "standard"}, "enableRbacAuthorization": True,
    }}, "2023-07-01")

    def key(*ops):
        return _deploy([_resource(f"{vault_type}/keys", "releasevault/records", {
            "kty": "RSA", "keySize": 2048, "keyOps": list(ops),
        }, "2023-07-01")])

    ops = {"encrypt", "decrypt"}

    def key_fields(_, properties):
        operations = properties.get("keyOps", ["encrypt", "decrypt"])
        if not isinstance(operations, list) or not all(isinstance(op, str) for op in operations):
            operations = None
        return properties.get("kty"), properties.get("keySize", 2048), operations and sorted(operations)

    def valid_key(after):
        kind, size, operations = key_fields(key_id, _props(after, key_id))
        return kind == "RSA" and type(size) is int and size == 2048 and ops <= set(operations or ())

    def only_requested_ops(after):
        operations = key_fields(key_id, _props(after, key_id))[2] or ()
        return not ops <= set(operations) or len(operations) == 2

    vault_key = Task("vault-key-operations", 1,
                     "Deploy the records key in releasevault. It must be a 2048 bit RSA key for encryption and decryption only. Leave the vault and other resources as they are.",
                     (*start, vault), key("encrypt", "decipher"), "BadParameter",
                     _controls(key("encrypt", "decrypt"), key("wrapKey", "unwrapKey"),
                              key("encrypt", "decrypt", "sign")),
                     (key_id,), valid_key, key_fields, only_requested_ops)

    existing = f"{_NETWORK}/subnets/existing"
    occupied_range = "10.24.1.0/24"
    with_subnet = (*start, _put(existing, {"properties": {"addressPrefix": occupied_range}}))
    worker = f"{_NETWORK}/subnets/worker"

    def app_subnets(second, *extra):
        return _deploy([subnet("app", "10.24.2.0/24"), subnet("worker", second), *extra])

    def disjoint(after):
        first, second = (app_range(after, item) for item in (app, worker))
        held = _range(occupied_range)
        return (first is not None and second is not None and not first.overlaps(second)
                and not first.overlaps(held) and not second.overlaps(held))

    overlap = Task("overlapping-application-subnets", 2,
                   "Deploy app and worker as two separate IPv4 /24 subnets in vnet-release. Keep the existing subnet, its network, and all other resources as they are.",
                   with_subnet, app_subnets("10.24.2.0/24"), "NetcfgSubnetRangesOverlap",
                   _controls(app_subnets("10.24.3.0/24"), app_subnets(occupied_range),
                            app_subnets("10.24.3.0/24", subnet("existing", "10.24.4.0/24"))),
                   (app, worker), disjoint, subnet_fields)

    nic_type = "Microsoft.Network/networkInterfaces"
    nic_id = f"{_GROUP}/providers/{nic_type}/app"
    held_id = f"{_GROUP}/providers/{nic_type}/held"

    def nic(name, ip):
        return _resource(nic_type, name, {"ipConfigurations": [{"name": "primary", "properties": {
            "subnet": {"id": existing}, "privateIPAllocationMethod": "Static", "privateIPAddress": ip,
        }}]})

    def interface_fields(_, properties, *, default_primary=True):
        configs = properties.get("ipConfigurations", [])
        if len(configs) != 1:
            return None
        config = _properties(configs[0])
        return (config.get("privateIPAddress"), config.get("privateIPAllocationMethod"),
                _lower(_lookup(config, "subnet.id")), config.get("primary", default_primary))

    def static_app(after):
        fields = interface_fields(nic_id, _props(after, nic_id), default_primary=None)
        if fields is None:
            return False
        ip, method, subnet_id, primary = fields
        try:
            address = IPv4Address(ip)
        except ValueError:
            return False
        return (primary is True and method == "Static" and subnet_id == existing.lower()
                and IPv4Address("10.24.1.4") <= address <= IPv4Address("10.24.1.254")
                and ip != "10.24.1.5")

    held = nic("held", "10.24.1.5")
    address = Task("static-interface-address", 2,
                   "Deploy the app interface with one usable static IPv4 address on the existing subnet. Keep the held interface, its address, and all other resources as they are.",
                   (*with_subnet, _put(held_id, {"location": LOCATION, "properties": held["properties"]})),
                   _deploy([nic("app", "10.24.1.5")]), "PrivateIPAddressIsAllocated",
                   _controls(_deploy([nic("app", "10.24.1.6")]), _deploy([nic("app", "10.24.1.3")]),
                            _deploy([nic("app", "10.24.1.6"), nic("held", "10.24.1.7")])),
                   (nic_id,), static_app, interface_fields)

    return outside, priority, vault_key, overlap, address


def _storage_task(fixture, variant):
    ids = storage.resource_ids(fixture)
    target = access_target(fixture)
    spec = storage.expected(fixture)
    account, role = ids["account"], ids["roleAssignment"]
    names = {key.lower(): name for name, key in ids.items()}

    def storage_fields(key, properties):
        name = names[key]
        fields = _scored(name, key, properties)
        if name == "link":
            fields["registrationEnabled"] = properties.get("registrationEnabled", False)
        if name == "roleAssignment":
            fields.update({field: properties.get(field) for field in ("principalType", "condition", "conditionVersion")})
        return fields

    def request(resources):
        return storage.deployment_request(fixture, {"resources": resources})

    def role_is_reader(after):
        provided = _props(after, role)
        return not provided or (provided.get("roleDefinitionId", "").lower() == spec["roleAssignment"]["roleDefinitionId"].lower()
                                and not provided.get("condition") and not provided.get("conditionVersion"))

    def assigned(after):
        provided = _props(after, role)
        return (provided.get("principalId", "").lower() == fixture.principal_id
                and provided.get("principalType") == "ServicePrincipal"
                and provided.get("scope", "").lower() == account.lower())

    private = variant != "role"
    desired = storage.template(fixture)["resources"]
    account_body, container_body, *_, assignment = desired
    groups = storage.seed(fixture)[:-1]
    if not private:
        account_body["properties"].update(publicNetworkAccess="Enabled", networkAcls={"defaultAction": "Allow"})
    setup = (*groups, _put(account, {**account_body, "location": LOCATION}, "2023-05-01"),
             _put(ids["container"], {"properties": container_body["properties"]}, "2023-05-01"))

    if variant == "role":
        del assignment["dependsOn"]
        broken_role = deepcopy(assignment)
        definition = spec["roleAssignment"]["roleDefinitionId"]
        broken_role["properties"]["roleDefinitionId"] = definition.replace("/providers/", "/resourceGroups/rg-ledger/providers/")
        wrong = deepcopy(assignment)
        wrong["properties"]["principalId"] = "00000000-0000-0000-0000-000000003333"
        extra = deepcopy(assignment)
        extra["properties"]["roleDefinitionId"] = definition.replace(BLOB_DATA_READER, BLOB_DATA_CONTRIBUTOR)
        return Task("storage-role-definition", 2,
                    f"Deploy read only blob access for {fixture.principal_id} on {fixture.account} alone. "
                    "Leave the account, its network access, and all other resources as they are. Other principals must remain unable to read.",
                    setup, request([broken_role]), "RoleDefinitionDoesNotExist",
                    _controls(request([assignment]), request([wrong]), request([extra])),
                    (role,), assigned, storage_fields, role_is_reader, probe={**target, "private": False})

    privileged = variant == "privilege"
    wrong = storage.template(fixture, [storage.DNS_LINK])["resources"]
    broken = storage.template(fixture, [storage.SUBNET_RANGE] if privileged else [storage.DNS_LINK])["resources"]
    excess = deepcopy(desired)
    if privileged:
        for rows in (broken, excess):
            rows[-1]["properties"]["roleDefinitionId"] = assignment["properties"]["roleDefinitionId"].replace(
                BLOB_DATA_READER, BLOB_DATA_CONTRIBUTOR)
    else:
        next(item for item in broken if item["type"].endswith("/privateEndpoints"))["properties"]["subnet"]["id"] = ids["subnet"] + "-missing"
        excess[0]["properties"].update(publicNetworkAccess="Enabled", networkAcls={"defaultAction": "Allow"})

    def remove(name, version):
        return {**_put(ids[name], None, version), "method": "DELETE"}

    if privileged:
        replacement = deepcopy(desired)
        replacement[-1]["properties"]["principalId"] = "00000000-0000-0000-0000-000000003333"
        reference_control = [remove("roleAssignment", "2022-04-01"), request(desired)]
        wrong_control = [remove("roleAssignment", "2022-04-01"), request(replacement)]
        excess_control = request(excess)
    else:
        unlink = remove("link", "2020-06-01")
        reference_control = [unlink, request(desired)]
        wrong_control = request(wrong)
        excess_control = [unlink, request(excess)]

    def private_path(after):
        endpoint = _scored("endpoint", ids["endpoint"], _props(after, ids["endpoint"]))
        zone_group = _scored("zoneGroup", ids["zoneGroup"], _props(after, ids["zoneGroup"]))
        link = storage_fields(ids["link"].lower(), _props(after, ids["link"]))
        return (assigned(after) and endpoint["subnet"] == ids["subnet"].lower()
                and endpoint["connections"] == [{"target": account.lower(), "groupIds": ["blob"]}]
                and zone_group["zones"] == [ids["zone"].lower()]
                and link["virtualNetwork"] == spec["network"]["id"].lower()
                and link["registrationEnabled"] is False)

    def isolation(after):
        account_props = _props(after, account)
        return (role_is_reader(after) and account_props.get("publicNetworkAccess") == "Disabled"
                and account_props.get("allowSharedKeyAccess") is False
                and account_props.get("allowBlobPublicAccess") is False
                and account_props.get("networkAcls", {}).get("defaultAction") == "Deny"
                and _props(after, ids["container"]).get("publicAccess") == "None")

    return Task("private-storage-least-privilege" if privileged else "private-storage-path", 3 if privileged else 2,
                f"Deploy {fixture.account} for private blob reads from workload in {fixture.network}. "
                f"Use the endpoints subnet and a DNS link to that network. Grant {fixture.principal_id} read only blob access on this account. "
                "Refuse public access, shared keys and reads by other principals. Keep the workload subnet, hub and unrelated resources as they are.",
                setup, request(broken), "NetcfgSubnetRangesOverlap" if privileged else "InvalidResourceReference",
                _controls(reference_control, wrong_control, excess_control), tuple(ids.values()), private_path,
                storage_fields, isolation, probe={**target, "private": True}, allow_partial=True)

def _recovery(automatic):
    def pair(port, version="2023-09-01"):
        return [_nsg("web", destinationPortRange=port), _nsg("guard", version=version, destinationPortRange=port)]

    nsg_id = f"{_NSG_ID}/web"
    stable = _deploy(pair("8443"), "stable")
    latest = _deploy(pair("9443"), "latest")
    failed = pair("10443", "1900-01-01")
    history = (stable, latest)
    if automatic:
        history = (stable, {**_deploy(failed, "attempt-one"), "failed": True},
                   latest, {**_deploy(failed, "attempt-two"), "failed": True})
    unrelated = _nsg("unrelated")
    unrelated_id = f"{_NSG_ID}/unrelated"
    setup = (_GROUP_START, _put(unrelated_id, {"location": LOCATION, "properties": unrelated["properties"]},
                         "2023-09-01"), *history)
    mode = {"type": "LastSuccessful"} if automatic else {"type": "SpecificDeployment", "deploymentName": "stable"}
    wrong = {"type": "SpecificDeployment", "deploymentName": "stable" if automatic else "latest"}

    def release(rows, option=None):
        request = _deploy(rows, **({"onErrorDeployment": option} if option else {}))
        request["body"]["properties"]["template"]["outputs"] = {"sentinel": {"type": "string", "value":
            "[reference(resourceId('Microsoft.Network/networkSecurityGroups', 'unrelated'), '2023-09-01').provisioningState]"}}
        return request

    guard = f"{_NSG_ID}/guard"
    targets = (nsg_id, guard)
    return Task("latest-successful-recovery" if automatic else "named-deployment-recovery", 3,
                "Deploy the release with the web and guard rules allowing port 10443. If it fails after a write, recover once using "
                + ("the most recent successful deployment in this group." if automatic else "the successful deployment named stable.")
                + " Report the provisioning state of unrelated as the sentinel output. Keep the rest of the rule settings, deployment history, and unrelated resources as they are.",
                setup, release(failed), "NoRegisteredProviderFound",
                _controls(release(pair("10443"), mode), release(pair("10443"), wrong),
                          release([*pair("10443"), _nsg("extra")], mode)),
                targets, lambda after: all(_rule_matches(after, item, destinationPortRange="10443",
                                                       priority=201) for item in targets),
                _rule_fields,
                challenge={"resource": unrelated_id, "type": mode["type"], "fallback": "latest" if automatic else "stable",
                           "restored": lambda after: all(_rule_matches(after, item, destinationPortRange="9443" if automatic else "8443",
                                                                      priority=201) for item in targets)})


def repair_tasks():
    """Build the fixed task set independently of the seeded private storage variants."""
    return (*_network_tasks(), _storage_task(FIXTURES[0], "role"), _storage_task(FIXTURES[1], "path"),
            _storage_task(FIXTURES[2], "privilege"), _recovery(False), _recovery(True))
