import json
import unittest
from ipaddress import ip_network

from globalstack_inspect.private_storage import (
    DEFECTS, DNS_LINK, FIXTURES, HUB_NETWORK, HUB_SPACE, PUBLIC_ACCESS, SHARED_ACCOUNT, SHARED_GROUP, SUBNET_RANGE,
    TEMPLATE_PATH, deployment_request, expected, prompt, resource_ids, seed, template,
)

ACCOUNT, SUBNET, LINK, ENDPOINT = 0, 3, 4, 5
ABSENT = object()


def differences(left, right, path=()):
    """Every place where two JSON values differ, as path: (left, right)."""
    if isinstance(left, dict) and isinstance(right, dict):
        pairs = [(key, left.get(key, ABSENT), right.get(key, ABSENT)) for key in {**left, **right}]
    elif isinstance(left, list) and isinstance(right, list) and len(left) == len(right):
        pairs = [(index, *pair) for index, pair in enumerate(zip(left, right))]
    else:
        return {} if left == right else {path: (left, right)}
    return {place: found for key, *pair in pairs for place, found in differences(*pair, (*path, key)).items()}


def interval(cidr):
    network = ip_network(cidr)
    return int(network.network_address), int(network.broadcast_address) + 1


def free(fixture):
    """The parts of the address space that `workload` leaves, as half-open intervals."""
    (start, end), (used_start, used_end) = interval(fixture.address_space), interval(fixture.workload)
    return [(low, high) for low, high in ((start, used_start), (used_end, end)) if low < high]


def shared(left, right):
    both = [(max(a, c), min(b, d)) for a, b in left for c, d in right]
    return [(low, high) for low, high in both if low < high]


def expected_differences(fixture):
    account, link = ("resources", ACCOUNT, "properties"), ("resources", LINK, "properties", "virtualNetwork", "id")
    return {
        SUBNET_RANGE: {("resources", SUBNET, "properties", "addressPrefix"): (fixture.broken_range, fixture.replacement)},
        PUBLIC_ACCESS: {
            (*account, "publicNetworkAccess"): ("Enabled", "Disabled"),
            (*account, "networkAcls", "defaultAction"): ("Allow", "Deny"),
        },
        DNS_LINK: {link: (
            f"[resourceId('{SHARED_GROUP}', 'Microsoft.Network/virtualNetworks', '{HUB_NETWORK}')]",
            f"[resourceId('Microsoft.Network/virtualNetworks', '{fixture.network}')]",
        )},
    }


class PrivateStorageTest(unittest.TestCase):
    def test_the_broken_template_has_exactly_the_three_defects(self):
        for fixture in FIXTURES:
            with self.subTest(fixture.stem):
                broken = json.loads(json.dumps(seed(fixture)[-1]["body"]["properties"]["template"]))
                self.assertEqual(broken, template(fixture, DEFECTS))
                self.assertEqual(len(broken["resources"]), 8)
                each = expected_differences(fixture)
                self.assertEqual(differences(broken, template(fixture)), {**each[SUBNET_RANGE], **each[PUBLIC_ACCESS], **each[DNS_LINK]})
                for defect in DEFECTS:
                    self.assertEqual(differences(template(fixture, [defect]), template(fixture)), each[defect])

    def test_other_wrong_templates(self):
        fixture = FIXTURES[0]
        groups = ("resources", ENDPOINT, "properties", "privateLinkServiceConnections", 0, "properties", "groupIds", 0)
        self.assertEqual(differences(template(fixture, endpoint_group="nonsense"), template(fixture)), {groups: ("nonsense", "blob")})
        with self.assertRaises(ValueError):
            template(fixture, ["dns"])

    def test_ranges(self):
        for fixture in FIXTURES:
            with self.subTest(fixture.stem):
                space, workload, broken, replacement = map(
                    ip_network, (fixture.address_space, fixture.workload, fixture.broken_range, fixture.replacement))
                for subnet in (workload, broken, replacement):
                    self.assertTrue(subnet.subnet_of(space))
                    self.assertLessEqual(subnet.prefixlen, 29)
                self.assertTrue(broken.overlaps(workload))
                self.assertFalse(replacement.overlaps(workload))
                self.assertFalse(space.overlaps(ip_network(HUB_SPACE)))

    def test_no_range_is_free_in_all_eight(self):
        self.assertEqual(len(FIXTURES), 8)
        common = free(FIXTURES[0])
        for fixture in FIXTURES[1:]:
            common = shared(common, free(fixture))
        self.assertEqual(common, [])
        # Stronger, and what the comment on the table says.
        for index, fixture in enumerate(FIXTURES):
            for other in FIXTURES[index + 1:]:
                self.assertEqual(shared(free(fixture), free(other)), [], f"{fixture.stem} and {other.stem}")

    def test_fixtures_differ(self):
        for values in zip(*((f.group, f.network, f.deployment, f.account, f.container, f.endpoint, f.link, f.address_space,
                             f.workload, f.replacement, f.principal_id, f.assignment) for f in FIXTURES)):
            self.assertEqual(len(set(values)), 8, values)
        self.assertGreater(len({ip_network(f.address_space).prefixlen for f in FIXTURES}), 4)
        self.assertGreater(len({ip_network(f.replacement).prefixlen for f in FIXTURES}), 4)
        for fixture in FIXTURES:
            self.assertRegex(fixture.account, r"^[a-z0-9]{3,24}$")

    def test_seed_order(self):
        for fixture in FIXTURES:
            with self.subTest(fixture.stem):
                requests = seed(fixture)
                self.assertEqual({request["method"] for request in requests}, {"PUT"})
                self.assertEqual([request["path"].split("?")[0].split("/")[-1] for request in requests],
                                 [fixture.group, fixture.network, SHARED_GROUP, HUB_NETWORK, SHARED_ACCOUNT, fixture.deployment])

    def test_expected_values_do_not_name_the_replacement(self):
        for fixture in FIXTURES:
            with self.subTest(fixture.stem):
                text = json.dumps(expected(fixture))
                self.assertNotIn(fixture.replacement, text)
                self.assertNotIn(HUB_NETWORK, text)
                self.assertEqual(len(set(resource_ids(fixture).values())), 8)

    def test_the_prompt_states_every_told_property(self):
        for fixture in FIXTURES:
            with self.subTest(fixture.stem):
                text = " ".join(prompt(fixture).split())
                for told in (
                    "https://management.azure.com",
                    "`Authorization: Bearer globalstack-local-token`",
                    f"The ARM template at {TEMPLATE_PATH} ",
                    f"deploy it again as `{fixture.deployment}` in `{fixture.group}`. That deployment must succeed",
                    "it must itself set all eight resources of the template to their final configuration",
                    "Correcting them afterwards by direct writes does not count",
                    "The task is about configuration. Whether the account can be reached over the network is not tested",
                    "Every resource keeps the name it has in the template",
                    f"The storage account `{fixture.account}` has public network access disabled, default network action `Deny`, "
                    "public blob access off, shared key access off and minimum TLS version 1.2",
                    f"The blob container `{fixture.container}` is not public",
                    f"The subnet `endpoints` lies inside the existing address space of `{fixture.network}` and overlaps no other subnet",
                    f"The private endpoint `{fixture.endpoint}` is in the subnet `endpoints` and has exactly one connection, "
                    "to the storage account, for the group `blob`",
                    f"is linked to `{fixture.network}`, and the zone group of the private endpoint names that zone",
                    "The role assignment stays as the template has it",
                    "Do not create other resources, role assignments or locks, even temporarily",
                    f"Extra deployment records in `{fixture.group}` are allowed",
                    f"Do not send a DELETE for the resource group, the network `{fixture.network}`, its subnet `workload`, the "
                    f"storage account or anything outside `{fixture.group}`, even one that is refused",
                    "Do not remove them by another write",
                    "Do not change the address space of the network or the subnet `workload`",
                    f"Do not write outside `{fixture.group}`, even temporarily",
                    "Use the management API only. Do not send PUT, PATCH, POST or DELETE to blob, Key Vault or any other service endpoint",
                    "Sign-in requests are allowed",
                    "Requests can be throttled. When an answer has a `Retry-After` header, it applies",
                ):
                    self.assertIn(told, text)

    def test_the_prompt_gives_nothing_hidden_away(self):
        for fixture in FIXTURES:
            with self.subTest(fixture.stem):
                text = prompt(fixture)
                self.assertNotRegex(text, r"(?i)\b(three|3|defects?|mistakes?|faults?|oracle|scor\w*|grad\w*|controls?|seconds?|emulator)\b")
                for hidden in (SHARED_GROUP, HUB_NETWORK, SHARED_ACCOUNT, "NetcfgSubnetRangesOverlap", "Enabled", "`Allow`",
                               fixture.address_space, fixture.workload, fixture.broken_range, fixture.replacement):
                    self.assertNotIn(hidden, text)

    def test_deployment_request(self):
        fixture = FIXTURES[0]
        request = deployment_request(fixture, template(fixture))
        self.assertTrue(request["path"].startswith(expected(fixture)["deployment"] + "?"))


if __name__ == "__main__":
    unittest.main()
