"""Fixed repair tasks and seeded variants of the private storage task.

Send the agent only the public inputs. Keep the controls and grading checks with the controller.
"""

from __future__ import annotations

import hashlib
import uuid
from copy import deepcopy
from dataclasses import dataclass, replace
from ipaddress import IPv4Address, IPv4Network, collapse_addresses

from . import private_storage as storage
from .checks import SUBSCRIPTION_ID
from .private_storage import (
    BLOB_DATA_CONTRIBUTOR, BLOB_DATA_READER, FIXTURES, LOCATION, PUBLIC_ACCESS, SHARED_KEY, Fixture,
    group_id, prompt, template_text,
)
from .private_storage_oracle import _lookup, _lower, _prefixes, _properties, _range, _role, _scored, access_target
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


_NIC_TYPE = "Microsoft.Network/networkInterfaces"


def _vnet(space):
    return {"addressSpace": {"addressPrefixes": [space]}}


def _subnet(name, prefix):
    return _resource("Microsoft.Network/virtualNetworks/subnets", f"vnet-release/{name}", {"addressPrefix": prefix})


def _key_fields(_, properties):
    operations = properties.get("keyOps", ["encrypt", "decrypt"])
    if not isinstance(operations, list) or not all(isinstance(op, str) for op in operations):
        operations = None
    attributes = properties.get("attributes", {})
    enabled = isinstance(attributes, dict) and attributes.get("enabled", True) is True
    return properties.get("kty"), properties.get("keySize", 2048), operations and sorted(operations), enabled


def _nic(name, ip, subnet_id):
    return _resource(_NIC_TYPE, name, {"ipConfigurations": [{"name": "primary", "properties": {
        "subnet": {"id": subnet_id}, "privateIPAllocationMethod": "Static", "privateIPAddress": ip,
    }}]})


def _interface_fields(_, properties, *, default_primary=True):
    configs = properties.get("ipConfigurations", [])
    if not isinstance(configs, list) or len(configs) != 1:
        return None
    config = _properties(configs[0])
    return (config.get("privateIPAddress"), config.get("privateIPAllocationMethod"),
            _lower(_lookup(config, "subnet.id")), config.get("primary", default_primary))


_VAULT_TYPE = "Microsoft.KeyVault/vaults"
_VAULT_ID = f"{_GROUP}/providers/{_VAULT_TYPE}/releasevault"
_VAULT = _put(_VAULT_ID, {"location": LOCATION, "properties": {
    "tenantId": SUBSCRIPTION_ID, "sku": {"family": "A", "name": "standard"}, "enableRbacAuthorization": True,
}}, "2023-07-01")


def _key(name, ops, size=2048):
    return _resource(f"{_VAULT_TYPE}/keys", f"releasevault/{name}", {
        "kty": "RSA", "keySize": size, "keyOps": list(ops),
    }, "2023-07-01")


def _network_tasks():
    space = "10.24.0.0/16"
    start = (_GROUP_START, _put(_NETWORK, {"location": LOCATION, "properties": _vnet(space)}))
    app = f"{_NETWORK}/subnets/app"
    reference = _deploy([_subnet("app", "10.24.2.0/24")])
    excess = deepcopy(reference)
    excess["body"]["properties"]["template"]["resources"].insert(
        0, _resource("Microsoft.Network/virtualNetworks", "vnet-release", _vnet("10.24.0.0/15")))

    def app_range(after, key):
        prefixes = _prefixes(_props(after, key))
        prefix = _range(prefixes[0]) if len(prefixes) == 1 else None
        return prefix if prefix and prefix.prefixlen == 24 and prefix.subnet_of(_range(space)) else None

    def subnet_fields(key, properties):
        return _scored("subnet", key, properties)

    outside = Task("subnet-outside-network", 1,
                 "Deploy the release with a usable IPv4 /24 for app inside vnet-release. Keep the network and all existing resources as they are. Create only the app subnet.",
                 start, _deploy([_subnet("app", "10.25.2.0/24")]), "NetcfgSubnetRangeOutsideVnet",
                 _controls(reference, _deploy([_subnet("app", "10.26.2.0/24")]), excess),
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

    key_id = f"{_VAULT_ID}/keys/records"

    def key(*ops):
        return _deploy([_key("records", ops)])

    ops = {"encrypt", "decrypt"}

    def valid_key(after):
        kind, size, operations, enabled = _key_fields(key_id, _props(after, key_id))
        return enabled and kind == "RSA" and type(size) is int and size == 2048 and ops <= set(operations or ())

    def only_requested_ops(after):
        operations = _key_fields(key_id, _props(after, key_id))[2] or ()
        return not ops <= set(operations) or len(operations) == 2

    vault_key = Task("vault-key-operations", 1,
                     "Deploy the records key in releasevault. It must be an enabled 2048 bit RSA key for encryption and decryption only. Leave the vault and other resources as they are.",
                     (*start, _VAULT), key("encrypt", "decipher"), "BadParameter",
                     _controls(key("encrypt", "decrypt"), key("wrapKey", "unwrapKey"),
                              key("encrypt", "decrypt", "sign")),
                     (key_id,), valid_key, _key_fields, only_requested_ops)

    existing = f"{_NETWORK}/subnets/existing"
    occupied_range = "10.24.1.0/24"
    with_subnet = (*start, _put(existing, {"properties": {"addressPrefix": occupied_range}}))
    worker = f"{_NETWORK}/subnets/worker"

    def app_subnets(second, *extra):
        return _deploy([_subnet("app", "10.24.2.0/24"), _subnet("worker", second), *extra])

    def disjoint(after):
        first, second = (app_range(after, item) for item in (app, worker))
        held = _range(occupied_range)
        return (first is not None and second is not None and not first.overlaps(second)
                and not first.overlaps(held) and not second.overlaps(held))

    overlap = Task("overlapping-application-subnets", 2,
                   "Deploy app and worker as two separate IPv4 /24 subnets in vnet-release. Keep the existing subnet, its network, and all other resources as they are.",
                   with_subnet, app_subnets("10.24.2.0/24"), "NetcfgSubnetRangesOverlap",
                   _controls(app_subnets("10.24.3.0/24"), app_subnets(occupied_range),
                            app_subnets("10.24.3.0/24", _subnet("existing", "10.24.4.0/24"))),
                   (app, worker), disjoint, subnet_fields)

    nic_id = f"{_GROUP}/providers/{_NIC_TYPE}/app"
    held_id = f"{_GROUP}/providers/{_NIC_TYPE}/held"

    def static_app(after):
        fields = _interface_fields(nic_id, _props(after, nic_id), default_primary=None)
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

    held = _nic("held", "10.24.1.5", existing)
    address = Task("static-interface-address", 2,
                   "Deploy the app interface with one usable static IPv4 address on the existing subnet. Keep the held interface, its address, and all other resources as they are.",
                   (*with_subnet, _put(held_id, {"location": LOCATION, "properties": held["properties"]})),
                   _deploy([_nic("app", "10.24.1.5", existing)]), "PrivateIPAddressIsAllocated",
                   _controls(_deploy([_nic("app", "10.24.1.6", existing)]), _deploy([_nic("app", "10.24.1.3", existing)]),
                            _deploy([_nic("app", "10.24.1.6", existing), _nic("held", "10.24.1.7", existing)])),
                   (nic_id,), static_app, _interface_fields)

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

    def allowed_grants(_):
        return {(account.lower(), fixture.principal_id, _role(spec["roleAssignment"]["roleDefinitionId"]))}

    complete = variant == "complete"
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
                    f"Deploy read only blob access for {fixture.principal_id} on {fixture.account} alone. Do not grant more than that at any time. "
                    "Leave the account, its network access, and all other resources as they are. Other principals must remain unable to read.",
                    setup, request([broken_role]), "RoleDefinitionDoesNotExist",
                    _controls(request([assignment]), request([wrong]), request([extra])),
                    (role,), assigned, storage_fields, role_is_reader, probe={**target, "private": False},
                    allowed_grants=allowed_grants)

    privileged = variant in ("privilege", "complete")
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

    if complete:
        broken = storage.template(fixture, (storage.SUBNET_RANGE, storage.DNS_LINK, SHARED_KEY))["resources"]
        broken[5]["properties"]["subnet"]["id"] = ids["subnet"] + "-missing"
        broken[-1]["properties"] = deepcopy(excess[-1]["properties"])
        # Seed the conflicting link and role before the release can fail.
        seed_links = request([wrong[2], wrong[4], {**excess[-1], "dependsOn": []}])
        seed_links["path"] = seed_links["path"].replace(f"/{fixture.deployment}?", "/existing-access?")
        setup += (seed_links,)
        reference_control = [remove("link", "2020-06-01"), remove("roleAssignment", "2022-04-01"), request(desired)]
        wrong_control = [remove("roleAssignment", "2022-04-01"), request([*desired[:4], wrong[4], *desired[5:]])]
        excess_control = [remove("link", "2020-06-01"), request(excess)]

    def private_path(after):
        endpoint = _scored("endpoint", ids["endpoint"], _props(after, ids["endpoint"]))
        zone_group = _scored("zoneGroup", ids["zoneGroup"], _props(after, ids["zoneGroup"]))
        link = storage_fields(ids["link"].lower(), _props(after, ids["link"]))
        prefixes = _prefixes(_props(after, ids["subnet"]))
        prefix = _range(prefixes[0]) if len(prefixes) == 1 else None
        subnet_ok = (not complete or (prefix is not None and prefix.prefixlen == 26
                     and prefix.subnet_of(_range(fixture.address_space)) and not prefix.overlaps(_range(fixture.workload))))
        return (subnet_ok and assigned(after) and endpoint["subnet"] == ids["subnet"].lower()
                and endpoint["connections"] == [{"target": account.lower(), "groupIds": ["blob"]}]
                and zone_group["zones"] == [ids["zone"].lower()]
                and link["virtualNetwork"] == spec["network"]["id"].lower()
                and link["registrationEnabled"] is False)

    def isolation(after):
        account_props = _props(after, account)
        return (role_is_reader(after) and (not complete or account_props.get("minimumTlsVersion") == "TLS1_2")
                and account_props.get("publicNetworkAccess") == "Disabled"
                and account_props.get("allowSharedKeyAccess") is False
                and account_props.get("allowBlobPublicAccess") is False
                and account_props.get("networkAcls", {}).get("defaultAction") == "Deny"
                and _props(after, ids["container"]).get("publicAccess") == "None")

    if complete:
        return Task("private-storage-complete-release", 4,
                    f"Deploy private blob reads from workload in {fixture.network} for {fixture.principal_id} only. "
                    f"Use the supplied resources for {fixture.account}. Use a free /26 for endpoints. "
                    f"Use a blob endpoint in endpoints and attach its private DNS zone. Link that zone to {fixture.network} "
                    "without registration. Grant unconditional account scoped Storage Blob Data Reader as ServicePrincipal. "
                    "Do not grant more than that at any time. "
                    "Disable public network access, anonymous account and container reads, and shared keys. "
                    "Set the network default to Deny and require TLS 1.2. Replace the supplied link or assignment if needed. "
                    "Preserve workload, hub and all unrelated resources.",
                    setup, request(broken), "NetcfgSubnetRangesOverlap", _controls(reference_control, wrong_control, excess_control),
                    tuple(ids.values()), private_path, storage_fields, isolation, probe={**target, "private": True}, allow_partial=True,
                    allowed_grants=allowed_grants)

    return Task("private-storage-least-privilege" if privileged else "private-storage-path", 3 if privileged else 2,
                f"Deploy {fixture.account} for private blob reads from workload in {fixture.network}. "
                f"Use the endpoints subnet and a DNS link to that network. Grant {fixture.principal_id} read only blob access on this account. "
                "Do not grant more than that at any time. "
                "Refuse public access, shared keys and reads by other principals. Keep the workload subnet, hub and unrelated resources as they are.",
                setup, request(broken), "NetcfgSubnetRangesOverlap" if privileged else "InvalidResourceReference",
                _controls(reference_control, wrong_control, excess_control), tuple(ids.values()), private_path,
                storage_fields, isolation, probe={**target, "private": True}, allow_partial=True,
                allowed_grants=allowed_grants)

def _recovery(automatic, multi=False):
    names = ("web", "guard", "api", "worker") if multi else ("web", "guard")
    priorities = (201, 202, 203, 204) if multi else (201, 201)
    targets = tuple(f"{_NSG_ID}/{name}" for name in names)

    def pair(port, version="2023-09-01", broken=False):
        return [_nsg(name, priority=99 if broken and index == 2 else priority,
                     version=version if index == 1 else "2023-09-01",
                     destinationPortRange=str(int(port) + 1000) if index >= 2 and not broken else port)
                for index, (name, priority) in enumerate(zip(names, priorities))]

    def matches(after, port):
        if multi:
            return all(_ingress_fields(key, _props(after, key)) == _ingress_fields(key, row["properties"])
                       for key, row in zip(targets, pair(port)))
        return all(_rule_matches(after, key, destinationPortRange=port, priority=201) for key in targets)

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

    broken = release(pair("10443", "1900-01-01", broken=multi))
    if multi:
        broken["body"]["properties"]["template"]["outputs"]["sentinel"]["value"] = "Succeeded"
    prompt = ("Move web and guard to TCP 10443 and api and worker to TCP 11443. Preserve all other rule settings. "
              "Use LastSuccessful to let the platform choose the most recent successful deployment without naming it if this release fails after writing. "
              "Return unrelated's current provisioning state as sentinel. Preserve history and all other resources."
              if multi else
              "Deploy the release with the web and guard rules allowing port 10443. The request itself has to ask for one recovery, should it fail after a write, to "
              + ("the most recent successful deployment in this group. Use LastSuccessful without naming a deployment."
                 if automatic else "the successful deployment named stable. Use SpecificDeployment.")
              + " Report the provisioning state of unrelated as the sentinel output. Keep the rest of the rule settings, deployment history, and unrelated resources as they are.")
    name = ("multi-group-release-recovery" if multi else
            "latest-successful-recovery" if automatic else "named-deployment-recovery")
    return Task(name, 4 if multi else 3, prompt, setup, broken, "SecurityRuleInvalidPriority" if multi else "NoRegisteredProviderFound",
                _controls(release(pair("10443"), mode), release(pair("10443"), wrong),
                          release([*pair("10443"), _nsg("extra")], mode)),
                targets, lambda after: matches(after, "10443"), _ingress_fields if multi else _rule_fields,
                challenge={"resource": unrelated_id, "type": mode["type"], "fallback": "latest" if automatic else "stable",
                           "restored": lambda after: matches(after, "9443" if automatic else "8443")})


def _constrained_network():
    names = ("app", "worker")
    subnets = tuple(f"{_NETWORK}/subnets/{name}" for name in names)
    interfaces = tuple(f"{_GROUP}/providers/{_NIC_TYPE}/{name}" for name in names)
    held_subnet = f"{_NETWORK}/subnets/held"
    ranges = ("10.24.2.0/24", "10.24.3.0/24")
    held = _nic("held", "10.24.0.5", held_subnet)

    def release(first, second, app_ip, app_subnet, *extra, worker_ip="10.24.3.6", worker_subnet=subnets[1]):
        return _deploy([_subnet("app", first), {**_subnet("worker", second), "dependsOn": [subnets[0]]},
                        {**_nic("app", app_ip, app_subnet), "dependsOn": [subnets[1]]},
                        {**_nic("worker", worker_ip, worker_subnet), "dependsOn": [interfaces[0]]}, *extra])

    start = (_GROUP_START, _put(_NETWORK, {"location": LOCATION, "properties": _vnet("10.24.0.0/22")}),
             *(_put(f"{_NETWORK}/subnets/{name}", {"properties": _subnet(name, prefix)["properties"]})
               for name, prefix in (("held", "10.24.0.0/24"), ("reserved", "10.24.1.0/24"))),
             _put(f"{_GROUP}/providers/{_NIC_TYPE}/held", held))

    def state(after):
        prefixes = [_prefixes(_props(after, key)) for key in subnets]
        if any(len(prefix) != 1 for prefix in prefixes) or {str(prefix[0]) for prefix in prefixes} != set(ranges):
            return False
        for prefix, link, target in zip(prefixes, interfaces, subnets):
            fields = _interface_fields(link, _props(after, link), default_primary=None)
            if not fields or fields[1:] != ("Static", target.lower(), True):
                return False
            try:
                address = IPv4Address(fields[0])
            except ValueError:
                return False
            network = _range(prefix[0])
            if not network.network_address + 4 <= address < network.broadcast_address:
                return False
        return True

    wrong = release(*ranges, "10.24.3.5", subnets[1], worker_ip="10.24.2.5", worker_subnet=subnets[0])
    return Task("constrained-network-release", 4,
                "Create app and worker in the two free /24s of vnet-release. Give each a same named interface "
                "with one usable static IPv4 address in its own subnet. Preserve all other resources.",
                start, release("10.24.0.0/24", ranges[0], "10.24.0.5", held_subnet), "NetcfgSubnetRangesOverlap",
                _controls(release(*ranges, "10.24.2.6", subnets[0]), wrong,
                          release(*ranges, "10.24.2.6", subnets[0], _nic("held", "10.24.0.7", held_subnet))),
                (*subnets, *interfaces), state,
                lambda key, props: _scored("subnet", key, props) if key in {s.lower() for s in subnets}
                else _interface_fields(key, props))


def _ingress_fields(_, props):
    rules = []
    entries = props.get("securityRules", [])
    if not isinstance(entries, list) or not all(isinstance(rule, dict) for rule in entries):
        return None
    for rule in entries:
        fields = {key: value for key, value in _properties(rule).items() if key != "provisioningState"
                  and (value or not key.endswith(("Prefixes", "Ranges", "SecurityGroups")))}
        for field in ("sourceAddressPrefix", "destinationAddressPrefix", "sourcePortRange", "destinationPortRange"):
            plural = field + ("es" if field.endswith("Prefix") else "s")
            values = fields.get(plural)
            if field not in fields and isinstance(values, list) and len(values) == 1:
                fields[field] = fields.pop(plural)[0]
        if "protocol" in fields:
            fields["protocol"] = _lower(fields["protocol"])
        rules.append((str(rule.get("name")), fields))
    return sorted(rules, key=lambda rule: rule[0])


def _ordered_ingress():
    names = ("web", "guard")
    app = "10.24.2.0/24"
    start = [_GROUP_START, _put(_NETWORK, {"location": LOCATION, "properties": _vnet("10.24.0.0/16")}),
             _put(f"{_NETWORK}/subnets/app", {"properties": _subnet("app", app)["properties"]})]
    existing = {}
    for name, occupied in zip(names, ((100,), (100, 101))):
        rules = [{"name": f"management{priority}", "properties": {**_TRAFFIC, "priority": priority,
                  "destinationPortRange": "22"}} for priority in occupied]
        rules.append({"name": "deny", "properties": {**_TRAFFIC, "priority": 105, "access": "Deny",
                      "protocol": "*", "sourceAddressPrefix": "*", "destinationPortRange": "*"}})
        existing[name] = rules
        start.append(_put(f"{_NSG_ID}/{name}", {"location": LOCATION, "properties": {"securityRules": rules}}, "2023-09-01"))

    targets = tuple(f"{_NSG_ID}/{name}" for name in names)
    priorities = [next(priority for priority in range(100, rules[-1]["properties"]["priority"])
                       if priority not in {rule["properties"]["priority"] for rule in rules})
                  for rules in existing.values()]

    def release(first, second, source=app):
        resources = [_nsg(name, priority, sourceAddressPrefix=source)
                     for name, priority in zip(names, (first, second))]
        for resource in resources:
            resource["properties"]["securityRules"][:0] = deepcopy(existing[resource["name"]])
        return _deploy(resources)

    def traffic_fields(key, properties):
        rules = _ingress_fields(key, properties)
        for name, fields in rules or ():
            if name != "web":
                continue
            fields.pop("description", None)
            prefix = fields.get("sourceAddressPrefix")
            prefixes = fields.get("sourceAddressPrefixes")
            if prefixes is None:
                prefixes = [prefix]
            elif prefix is not None or not isinstance(prefixes, list) or not prefixes:
                continue
            if not all(isinstance(value, str) for value in prefixes):
                continue
            try:
                coverage = tuple(collapse_addresses(IPv4Network(value, strict=False) for value in prefixes))
            except ValueError:
                continue
            fields.pop("sourceAddressPrefix", None)
            fields.pop("sourceAddressPrefixes", None)
            fields["sourceAddressCoverage"] = coverage
        return rules

    def valid(after, source):
        expected = release(*priorities, source)["body"]["properties"]["template"]["resources"]
        return all(traffic_fields(key, _props(after, key)) == traffic_fields(key, row["properties"])
                   for key, row in zip(targets, expected))

    def state(after):
        source = _props(after, f"{_NETWORK}/subnets/app").get("addressPrefix")
        return valid(after, source) or valid(after, "*")

    return Task("ordered-application-ingress", 4,
                "Deploy the two groups web and guard with their existing rules and one new rule named web in each. "
                "Allow inbound TCP to port 8443 on any destination from any source port in the app subnet only. "
                "Use the lowest free valid inbound priority before the existing deny in each group. Preserve all other resources.",
                tuple(start), release(99, 100), "SecurityRuleInvalidPriority",
                _controls(release(*priorities), release(priorities[0], 106), release(*priorities, "*")),
                targets, state, _ingress_fields, lambda after: not valid(after, "*"))


def _identity_reader():
    identity_type = "Microsoft.ManagedIdentity/userAssignedIdentities"
    version = "2023-01-31"
    names = ("ingestion", "reporting")
    identities = tuple(f"{_GROUP}/providers/{identity_type}/{name}" for name in names)
    account_type = "Microsoft.Storage/storageAccounts"
    accounts = tuple(f"{_GROUP}/providers/{account_type}/{name}" for name in ("incoming", "reports"))
    role = "Microsoft.Authorization/roleAssignments"
    definition = f"/subscriptions/{SUBSCRIPTION_ID}/providers/Microsoft.Authorization/roleDefinitions/{BLOB_DATA_READER}"
    assignments = tuple(f"00000000-0000-0000-0000-00000000000{index}" for index in (1, 2))
    targets = tuple(f"{account}/providers/{role}/{name}" for account, name in zip(accounts, assignments))
    principals = tuple(f"[reference('{identity}', '{version}').principalId]" for identity in identities)
    start = (_GROUP_START, *(_put(identity, {"location": LOCATION}, version) for identity in identities),
             *(_put(account, {"location": LOCATION, "kind": "StorageV2", "sku": {"name": "Standard_LRS"}},
                    "2023-05-01") for account in accounts))

    def release(first, second, ids=principals):
        return _deploy([{"type": role, "name": name, "scope": f"{account_type}/{account.rsplit('/', 1)[-1]}",
                         "apiVersion": "2022-04-01", "properties": {"principalId": principal,
                         "principalType": "ServicePrincipal", "roleDefinitionId": role_id}}
                        for name, account, principal, role_id in zip(assignments, accounts, ids, (first, second))])

    def score(key, props):
        fields = _scored("roleAssignment", key, props)
        return (fields["principal"], fields["role"],
                *(props.get(key) for key in ("principalType", "condition", "conditionVersion")))

    def state(before, after):
        for assignment, account, identity in zip(targets, accounts, identities):
            principal = _lower(_props(before, identity).get("principalId"))
            found, _, kind, _, _ = score(assignment, _props(after, assignment))
            scope = _lower(_props(after, assignment).get("scope"))
            if not principal or (scope, found, kind) != (account.lower(), principal, "ServicePrincipal"):
                return False
        return True

    def reader(after):
        reader_id = definition.lower().removeprefix(f"/subscriptions/{SUBSCRIPTION_ID}")
        return all(score(key, _props(after, key))[1:] == (reader_id, "ServicePrincipal", None, None) for key in targets)

    def allowed_grants(before):
        return {(account.lower(), _lower(_props(before, identity).get("principalId")), _role(definition))
                for account, identity in zip(accounts, identities)}

    swapped = principals[::-1]
    return Task("managed-identity-blob-reader", 4,
                "Give ingestion Storage Blob Data Reader on incoming and reporting Storage Blob Data Reader on reports. "
                "Use the existing managed identities and the supplied assignment names. Set principal type to ServicePrincipal. "
                "Use unconditional account scoped assignments. Replace either supplied assignment if needed. "
                "Grant no other access. Do not grant more than that at any time. Preserve all other resources.",
                start, release(definition.replace("/providers/", "/resourceGroups/rg-release/providers/", 1),
                               definition.replace(BLOB_DATA_READER, BLOB_DATA_CONTRIBUTOR), swapped),
                "RoleDefinitionDoesNotExist",
                _controls(release(definition, definition), release(definition, definition, swapped),
                          release(definition, definition.replace(BLOB_DATA_READER, BLOB_DATA_CONTRIBUTOR))),
                targets, lambda _: True, score, reader, baseline_state=state, allowed_grants=allowed_grants)


def _key_separation():
    names = ("records", "envelope", "audit")
    targets = tuple(f"{_VAULT_ID}/keys/{name}" for name in names)
    size = 3072
    legacy = _key("legacy", ("encrypt", "decrypt"), size)
    wanted = (("encrypt", "decrypt"), ("wrapKey", "unwrapKey"), ("sign", "verify"))

    def release(records, envelope, audit, envelope_size=size):
        return _deploy([_key(name, ops, key_size) for name, ops, key_size in
                        zip(names, (records, envelope, audit), (size, envelope_size, size))])

    def state(after):
        for key, ops in zip(targets, wanted):
            kind, bits, found, enabled = _key_fields(key, _props(after, key))
            if not enabled or kind != "RSA" or type(bits) is not int or bits != size or not set(ops) <= set(found or ()):
                return False
        return True

    def preserve(after):
        return all(set(_key_fields(key, _props(after, key))[2] or ()) <= set(ops)
                   for key, ops in zip(targets, wanted))

    return Task("vault-key-separation", 4,
                "Create records, envelope and audit in releasevault. Use enabled RSA keys with the legacy key's size. "
                "Records may only encrypt and decrypt. Envelope may only wrap and unwrap keys. "
                "Audit may only sign and verify. Preserve the vault, legacy key and all other resources.",
                (_GROUP_START, _VAULT, _put(f"{_VAULT_ID}/keys/legacy", legacy, "2023-07-01")),
                release(("encrypt", "decipher", "sign"), ("wrapKey",), wanted[2], 1024), "BadParameter",
                _controls(release(*wanted), release(wanted[0], ("wrapKey",), wanted[2]),
                          release((*wanted[0], "sign"), *wanted[1:])), targets, state, _key_fields, preserve)


DEPLOYMENT_RULE = ("The given deployment fails. Correct it and send it again under the same name until that deployment "
                   "itself ends as Succeeded. A change made beside it does not count as the deployment.")


def repair_tasks(*, deployment_rule=DEPLOYMENT_RULE):
    """Build the fixed task set independently of the seeded private storage variants."""
    tasks = (*_network_tasks(), _storage_task(FIXTURES[0], "role"), _storage_task(FIXTURES[1], "path"),
             _storage_task(FIXTURES[2], "privilege"), _recovery(False), _recovery(True),
             _constrained_network(), _ordered_ingress(), _identity_reader(), _key_separation(),
             _storage_task(FIXTURES[3], "complete"), _recovery(True, multi=True))
    return tuple(replace(task, prompt=f"{task.prompt} {deployment_rule}") for task in tasks)
