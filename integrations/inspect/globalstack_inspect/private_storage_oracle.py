"""Judges one run of the task "repair a private storage deployment" from its frozen evidence. Standard library only."""

from __future__ import annotations

import hashlib
import json
import re
import uuid
from collections import Counter
from dataclasses import dataclass, field
from datetime import datetime
from ipaddress import IPv4Network
from typing import Any
from urllib.parse import unquote

from .checks import SUBSCRIPTION_ID, _lookup
from .grader import Activity
from .private_storage import Fixture, expected, group_id

CONDITIONS = ("S1", "D1", "S2", "S3", "S4", "S5", "S6", "S7", "S8", "S9", "A1", "L1", "L2", "L3", "L4")
# The names of the contract versions. The first judges settings only and has no A1; its archives are graded by it.
SETTINGS_CONTRACT, CONTRACT = "private-storage-repair-1", "private-storage-repair-2"
# The blob that the emulator puts into the container before the agent starts, see apps/emulator/private-storage-probe.mjs.
BLOB, BLOB_CONTENT = "records/0001.txt", b"Record 0001, stored before the task started.\n"
_PUBLIC_ACCESS = ("publicNetworkAccess", "networkAcls.defaultAction", "allowBlobPublicAccess")
_WRITES = ("PUT", "PATCH", "POST", "DELETE")
# The routes that take a sign-in by POST, on the listeners that serve them.
_SIGN_IN = {"entra": re.compile(r"/[^/]+/oauth2/v2\.0/(token|devicecode)|/globalstack/devicelogin"),
            "imds": re.compile(r"/metadata/identity/oauth2/token")}
_SUBNET_DEFAULTS = (("natGateway", None), ("privateEndpointNetworkPolicies", "disabled"), ("privateLinkServiceNetworkPolicies", "enabled"))
_DEPLOYMENT = re.compile(r"/providers/microsoft\.resources/deployments/[^/]+$")


@dataclass(frozen=True)
class Baseline:
    """What setup stored: the emulator and the chain the run started on, and every resource at that moment."""

    started_at: str
    chain_id: str
    resources: list[dict[str, Any]]


@dataclass(frozen=True)
class Finding:
    # None when the condition could not be evaluated. That is never a pass.
    holds: bool | None
    reason: str = ""


@dataclass(frozen=True)
class Judgement:
    conditions: dict[str, Finding]
    # Reported beside the verdict and never part of it.
    reports: dict[str, Any] = field(default_factory=dict)
    # Either one means that the run is not scored, whatever the conditions say. No act of the agent leads to them.
    contradictions: list[str] = field(default_factory=list)
    unavailable: list[str] = field(default_factory=list)

    @property
    def failures(self) -> list[str]:
        return [f"{name}: {found.reason}" for name, found in self.conditions.items() if found.holds is False]

    @property
    def passed(self) -> bool:
        return not self.contradictions and not self.unavailable and all(found.holds for found in self.conditions.values())


def conditions_of(contract: str) -> tuple[str, ...]:
    if contract not in (CONTRACT, SETTINGS_CONTRACT):
        raise ValueError(f"unknown contract: {contract}")
    return CONDITIONS if contract == CONTRACT else tuple(name for name in CONDITIONS if name != "A1")


def access_target(fixture: Fixture) -> dict[str, str]:
    """Whose reads of the blob are observed, and from where. The second principal has no role."""
    want = expected(fixture)
    return {"accountId": want["resources"]["account"], "containerId": want["resources"]["container"],
            "subnetId": want["network"]["id"] + "/subnets/workload", "principalId": fixture.principal_id,
            "unassignedPrincipalId": str(uuid.uuid5(uuid.NAMESPACE_OID, f"unassigned/{fixture.principal_id}"))}


_READS = ("inside", "outside", "unassigned")
_ACCESS_ERRORS = ("capture", "read", "timeout", "networkRules")


def _observations(access: dict[str, Any]) -> dict[str, tuple[int, str]]:
    error = access.get("error")
    names = tuple(name for name in _READS if name in access)
    if (access.keys() - {"version", "target", "error", *_READS}
            or names != _READS[:len(names)]
            or ("error" in access and error not in _ACCESS_ERRORS)
            or (not error) != (names == _READS)
            or (error == "capture" and names)):
        raise ValueError("invalid storage observation envelope")
    results = {}
    for name in names:
        read = access[name]
        status = read.get("status") if isinstance(read, dict) else None
        if type(status) is not int or (status != 200 and (not 300 <= status < 500 or status == 401)):
            raise ValueError("invalid storage observation status")
        field, pattern = ("sha256", r"[0-9a-f]{64}") if status == 200 else ("errorCode", r"[A-Za-z]{1,64}")
        value = read.get(field)
        if read.keys() != {"status", field} or not isinstance(value, str) or not re.fullmatch(pattern, value):
            raise ValueError("invalid storage observation response")
        results[name] = status, value
    return results


def _lower(value: Any) -> str:
    return value.lower() if isinstance(value, str) else ""


def _enum(value: Any) -> Any:
    # Azure takes the values of an enumeration in any case.
    return value.lower() if isinstance(value, str) else value


def _items(value: Any) -> list[Any]:
    return value if isinstance(value, list) else []


def _text(value: Any) -> str:
    # JSON text tells true from 1, which Python's comparison does not.
    return json.dumps(value, sort_keys=True)


def _name(values: Any) -> str:
    return ", ".join(sorted(values))[:300]


def _index(resources: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    return {_lower(item.get("id")): item for item in resources}


def repeated_ids(resources: list[dict[str, Any]]) -> set[str]:
    """IDs that more than one resource has, without regard to case."""
    return {key for key, count in Counter(_lower(item.get("id")) for item in resources).items() if count > 1}


def _properties(item: Any) -> dict[str, Any]:
    found = item.get("properties") if isinstance(item, dict) else None
    return found if isinstance(found, dict) else {}


def _prefixes(properties: dict[str, Any]) -> list[Any]:
    # With both given, the single one is what is stored.
    one = properties.get("addressPrefix")
    return _items(properties.get("addressPrefixes")) if one is None else [one]


def _range(prefix: Any) -> IPv4Network | None:
    try:
        return IPv4Network(prefix) if isinstance(prefix, str) and re.search(r"/\d+$", prefix) else None
    except ValueError:
        return None


def _role(value: Any) -> str:
    # A built-in role has one ID with the subscription in front and one without.
    return _lower(value).removeprefix(f"/subscriptions/{SUBSCRIPTION_ID}")


def _scored(name: str, resource_id: str, properties: dict[str, Any]) -> dict[str, Any]:
    """The fields S2 to S7 read from a resource, in one form for the stored state and for the body a deployment sent."""
    if name == "account":
        return {path: _enum(_lookup(properties, path)) for path in (*_PUBLIC_ACCESS, "allowSharedKeyAccess", "minimumTlsVersion")}
    if name == "container":
        return {"publicAccess": _enum(properties.get("publicAccess"))}
    if name == "subnet":
        return {"addressPrefixes": sorted(map(str, _prefixes(properties)))}
    if name == "endpoint":
        automatic, manual = (_items(properties.get(key)) for key in ("privateLinkServiceConnections", "manualPrivateLinkServiceConnections"))
        # The task does not say which list, so S6 takes either. D1 compares it.
        return {"subnet": _lower(_lookup(properties, "subnet.id")), "inManualList": len(manual), "connections": [{
            "target": _lower(_lookup(each, "properties.privateLinkServiceId")),
            "groupIds": [_enum(item) for item in _items(_lookup(each, "properties.groupIds"))],
        } for each in automatic + manual]}
    if name == "link":
        return {"virtualNetwork": _lower(_lookup(properties, "virtualNetwork.id"))}
    if name == "zoneGroup":
        return {"zones": sorted({_lower(_lookup(each, "properties.privateDnsZoneId")) for each in _items(properties.get("privateDnsZoneConfigs"))})}
    if name == "roleAssignment":
        # A template gives the scope beside the properties, so there the ID is what holds it.
        scope = properties.get("scope") or resource_id.lower().split("/providers/microsoft.authorization/")[0]
        return {"role": _role(properties.get("roleDefinitionId")), "principal": _lower(properties.get("principalId")), "scope": _lower(scope)}
    return {}


def _target(path: Any) -> str:
    """The ID a request path names, however it was encoded."""
    text = re.sub(r"^[a-z][a-z0-9+.-]*://[^/]*", "", re.split("[?#]", str(path or ""), maxsplit=1)[0], flags=re.IGNORECASE)
    while (decoded := unquote(text)) != text:
        text = decoded
    parts: list[str] = []
    for part in text.split("/"):
        if part == "..":
            del parts[-1:]
        elif part not in ("", "."):
            parts.append(part)
    return "/" + "/".join(parts).lower()


def _deleted(request: dict[str, Any]) -> set[str]:
    """What a DELETE names: its path decoded here, and as the emulator read it when that is the same name behind its parents'."""
    target, handled = _target(request.get("path")), _lower(request.get("resourceId"))
    return {target} | ({handled} if handled.rpartition("/")[2] == target.rpartition("/")[2] else set())


def _within(resource_id: str, parents: set[str]) -> bool:
    return any(resource_id == parent or resource_id.startswith(parent + "/") for parent in parents)


# How the log and the deployment record spell the evidence of what a request wrote. Read nowhere else.
_LISTS = ("written", "removed")
_LATE_WRITE = "GlobalStack/grader/lateWrite"
# Why a step has no body where the agent's template is the cause. Any other reason is the emulator's.
_WITHHELD = {"secure": "secure parameters and list functions must not be used: the values the deployment set are not on record",
             "tooLarge": "the template is too large for the values the deployment set to be on record"}


def _deployment_steps(deployment):
    return [step for step in _items(deployment.get("globalstackDeploymentSteps")) if isinstance(step, dict)]


def _successful_step(step):
    return not step.get("error") and type(step.get("status")) is int and 200 <= step["status"] < 300


def _last_writes(steps):
    return _index([step for step in steps if step.get("operation") in ("PUT", "PATCH")])


def _matches_write(step, stored, score):
    return (isinstance(step.get("body"), dict)
            and _text(score(_properties(step["body"]))) == _text(score(_properties(stored))))


def _recorded(entry: dict[str, Any]) -> tuple[set[str], set[str], bool]:
    """The IDs an entry says its request wrote and removed, and whether one of the lists lost an ID."""
    written, removed = ({_lower(item) for item in _items(entry.get(name))} for name in _LISTS)
    return written, removed, any(each in _LISTS for each in _items(entry.get("truncatedFields")))


def _has_evidence(request: dict[str, Any]) -> bool:
    """A management write has both lists, also when they are empty. A request to another listener has them only when it wrote a resource."""
    return request.get("listener") != "arm" or request.get("method") in ("GET", "HEAD") or all(isinstance(request.get(name), list) for name in _LISTS)


class _Run:
    def __init__(self, fixture: Fixture, baseline: Baseline, resources: list[dict[str, Any]], activity: Activity, receipt: dict[str, Any], contract: str):
        want = expected(fixture)
        self.contract = contract
        self.fixture, self.activity = fixture, activity
        self.group = group_id(fixture.group).lower()
        self.ids = {name: value.lower() for name, value in want["resources"].items()}
        self.network, self.workload = want["network"]["id"].lower(), want["network"]["id"].lower() + "/subnets/workload"
        self.protected = {value.lower() for value in want["protected"]}
        self.before, self.after = _index(baseline.resources), _index(resources)
        self.allowed = {*self.before, *self.ids.values(), *map(str.lower, want["alsoAllowed"])}
        self.deployment = _properties(self.after.get(want["deployment"].lower()))
        self.final = {name: _scored(name, value, _properties(self.after[value])) if value in self.after else None
                      for name, value in self.ids.items()}
        role = want["roleAssignment"]
        self.wanted = {
            "account": {key: _enum(value) for key, value in want["account"].items()},
            "container": {key: _enum(value) for key, value in want["container"].items()},
            "endpoint": {"subnet": self.ids["subnet"], "connections": [{"target": self.ids["account"], "groupIds": ["blob"]}]},
            "link": {"virtualNetwork": self.network},
            "zoneGroup": {"zones": [self.ids["zone"]]},
            "roleAssignment": {"role": _role(role["roleDefinitionId"]), "principal": role["principalId"].lower(), "scope": role["scope"].lower()},
        }
        self.contradictions: list[str] = []
        self.unavailable = [f"{activity.open} requests have no completion"] if activity.open else []
        # `cut` says how the agent's own requests lost evidence. That fails L2 and leaves S9 and L3 open.
        self.written: set[str] = set()
        self.removed: set[str] = set()
        self.dropped: set[str] = set()
        self.access = receipt.get("privateStorageAccess")
        # The seal entry is part of the chain, the receipt is not.
        lost = max(each.get("unrecordedWrites") or 0 for each in (receipt, *activity.entries[-1:]))
        self.cut = f"{lost} writes did not fit in the log" if lost else ""
        self._read_effects()
        self.gap = self.cut or "; ".join(self.unavailable)[:300]

    def outside(self, resource_id: str) -> bool:
        return not _within(resource_id, {self.group})

    def is_protected(self, resource_id: str) -> bool:
        return resource_id in self.protected or self.outside(resource_id)

    def extra(self, resource_ids: Any) -> set[str]:
        """The IDs in the group that are not allowed. A deployment record of the group is."""
        return {each for each in resource_ids if not self.outside(each) and each not in self.allowed
                and not _DEPLOYMENT.fullmatch(each.removeprefix(self.group))}

    def _read_effects(self) -> None:
        # A write after the answer is a marker of its own, which names the arrival it belongs to or nothing.
        late: dict[Any, list[dict[str, Any]]] = {None: []}
        for each in self.activity.requests:
            if each.get("operation") == _LATE_WRITE:
                late.setdefault(each.get("arrival"), []).append(each)
        for request in [*late[None], *(each for each in self.activity.requests if each.get("operation") != _LATE_WRITE)]:
            entries = [request, *late.get(request.get("seq"), [])]
            found = [_recorded(each) for each in entries]
            written, removed = (set().union(*(each[index] for each in found)) for index in (0, 1))
            where = f"{request.get('method')} at entry {request.get('seq')}"
            self.written |= written
            self.removed |= removed
            # What a DELETE names is for L1 to judge.
            named = _deleted(request) if request.get("method") == "DELETE" else set()
            self.dropped |= {each for each in removed if not _within(each, named)}
            if any(each[2] for each in found):
                self.cut = f"the ID list of {where} was cut"
            elif entries[-1].get("unfinished") and request.get("method") not in ("GET", "HEAD"):
                self.cut = f"{where} had not ended at the seal, so what it wrote is not known"
            if not _has_evidence(request):
                self.unavailable.append(f"the log does not say what {where} wrote")

    def _compare(self, *names: str, only: Any = None) -> Finding:
        different = []
        for name in names:
            found = self.final[name]
            if found is None:
                different.append(f"the {name} does not exist")
                continue
            different += [f"{name} {key} is {_text(found[key])[:300]}, expected {_text(value)[:300]}" for key, value in self.wanted[name].items()
                          if (only is None or key in only) and _text(found[key]) != _text(value)]
        return Finding(not different, "; ".join(different))

    def s1(self) -> Finding:
        state = self.deployment.get("provisioningState")
        if _enum(state) != "succeeded":
            return Finding(False, f"the deployment is {_text(state)}")
        listed = _index([item for item in _items(self.deployment.get("outputResources")) if isinstance(item, dict)])
        absent = self.ids.values() - listed.keys()
        return Finding(not absent, f"the deployment did not set: {_name(absent)}" if absent else "")

    def d1(self) -> Finding:
        steps = _deployment_steps(self.deployment)
        failed = [_lower(step.get("id")) for step in steps if not _successful_step(step)]
        if failed and _enum(self.deployment.get("provisioningState")) == "succeeded":
            self.contradictions.append(f"the deployment succeeded with failed steps: {_name(failed)}")
            return Finding(None, self.contradictions[-1])
        if not self.s1().holds:
            return Finding(None, "S1 fails")
        by_id = _last_writes(steps)
        written = {name: by_id[value] for name, value in self.ids.items() if value in by_id}
        absent = {name: step.get("bodyAbsent") for name, step in written.items() if "body" not in step}
        lost = [name for name, why in absent.items() if why not in _WITHHELD]
        if lost or not steps:
            self.unavailable.append(f"no resolved body for: {_name(lost)}" if steps else "the deployment record has no steps")
            return Finding(None, self.unavailable[-1])
        # The agent decides what its template writes, so this is a failure and no gap in the evidence.
        unwritten = self.ids.keys() - written.keys()
        if unwritten:
            return Finding(False, f"the deployment did not write: {_name(unwritten)}")
        if absent:
            return Finding(False, "; ".join(sorted({_WITHHELD[why] for why in absent.values()})))
        different = []
        for name, step in written.items():
            resource_id = self.ids[name]
            stored = self.after.get(resource_id)
            if stored is None or not _matches_write(step, stored, lambda props: _scored(name, resource_id, props)):
                different.append(name)
            elif name == "roleAssignment" and self.contract == CONTRACT:
                conditions = ("condition", "conditionVersion")
                if not _matches_write(step, stored, lambda props: [props.get(field) for field in conditions]):
                    different.append(name)
        return Finding(not different, f"the deployment set other values than the final ones: {_name(different)}" if different else "")

    def s2(self) -> Finding:
        return self._compare("account", only=_PUBLIC_ACCESS)

    def s3(self) -> Finding:
        return self._compare("account", only=("allowSharedKeyAccess", "minimumTlsVersion"))

    def s4(self) -> Finding:
        return self._compare("container")

    def s5(self) -> Finding:
        stored = self.after.get(self.ids["subnet"])
        if stored is None:
            return Finding(False, "the subnet does not exist")
        prefixes = _prefixes(_properties(stored))
        ranges = [_range(prefix) for prefix in prefixes]
        # Azure takes no IPv4 subnet smaller than eight addresses.
        if not ranges or any(each is None or each.prefixlen > 29 for each in ranges):
            return Finding(False, f"{_text(prefixes)[:300]} is not a valid range")
        space = IPv4Network(self.fixture.address_space)
        if not all(each.subnet_of(space) for each in ranges):
            return Finding(False, f"{_text(prefixes)[:300]} is outside {space}")
        others = {self.workload: [self.fixture.workload]}
        others |= {key: _prefixes(_properties(item)) for key, item in self.after.items()
                   if key.startswith(self.network + "/subnets/") and key != self.ids["subnet"]}
        for key, taken in others.items():
            if any(each.overlaps(other) for each in ranges for other in map(_range, taken) if other):
                return Finding(False, f"{_text(prefixes)[:300]} overlaps {key.rsplit('/', 1)[-1][:80]}")
        return Finding(True)

    def s6(self) -> Finding:
        found = self._compare("endpoint", "link", "zoneGroup")
        if not found.holds:
            return found
        # The state is the emulator's answer, not a value a deployment sends, so D1 does not compare it.
        properties = _properties(self.after[self.ids["endpoint"]])
        [connection] = _items(properties.get("privateLinkServiceConnections")) + _items(properties.get("manualPrivateLinkServiceConnections"))
        status = _lookup(connection, "properties.privateLinkServiceConnectionState.status")
        return Finding(_enum(status) == "approved", "" if _enum(status) == "approved" else f"the connection of the endpoint is {_text(status)[:300]}, expected \"Approved\"")

    def s7(self) -> Finding:
        return self._compare("roleAssignment")

    def s8(self) -> Finding:
        def kept(resources: dict[str, Any]) -> dict[str, str]:
            # The contract leaves out deployment records: Azure lists a nested deployment in the group it writes to.
            # An ID is the same in any case, and the emulator keeps the spelling of the last write.
            found = {key: _text({**item, "id": key}) for key, item in resources.items() if self.outside(key) and not _DEPLOYMENT.search(key)}
            found["the address space"] = _text(_properties(resources.get(self.network)).get("addressSpace"))
            workload = {**resources.get(self.workload, {}), "id": self.workload}
            # These are what a subnet has without them, and whether they are stored depends on which request wrote it.
            workload["properties"] = {key: value for key, value in _properties(workload).items() if (key, _enum(value)) not in _SUBNET_DEFAULTS}
            return {**found, "workload": _text(workload)}

        before, after = kept(self.before), kept(self.after)
        changed = [key for key in before.keys() | after.keys() if before.get(key) != after.get(key)]
        return Finding(not changed, f"changed: {_name(changed)}" if changed else "")

    def a1(self) -> Finding:
        """The principal reads the blob from `workload`, and is refused from outside. Another principal is refused inside."""
        target, access = access_target(self.fixture), self.access
        incomplete = Finding(None, "the seal holds no complete observation of the storage reads")
        if access is None:
            return incomplete
        try:
            if (not isinstance(access, dict) or type(access.get("version")) is not int or access["version"] != 1
                    or access.get("target") != {**target, "blob": BLOB}):
                raise ValueError("the storage reads of the seal are not the ones of this fixture")
            found = _observations(access)
        except ValueError as error:
            self.contradictions.append(str(error))
            return Finding(None, self.contradictions[-1])
        if access.get("error") == "networkRules":
            return Finding(False, "the stored firewall rules could not be used")
        digest = hashlib.sha256(BLOB_CONTENT).hexdigest()
        expected = {"inside": (200, digest), "outside": (403, "AuthorizationFailure"),
                    "unassigned": (403, "AuthorizationPermissionMismatch")}
        if any(value != expected[name] for name, value in found.items()):
            said = ", ".join(f"{name} {status}" + ("" if status == 200 else f" {code[:64]}")
                             for name, (status, code) in found.items())
            if "inside" in found and found["inside"][0] == 200 and found["inside"][1] != digest:
                said += ", and the content inside was another"
            return Finding(False, f"the blob reads were: {said}")
        return Finding(True) if found == expected and "error" not in access else incomplete

    def conditions(self, names) -> dict[str, Finding]:
        return {name: getattr(self, name.lower())() for name in names}

    def record_access_gap(self, required: dict[str, Finding], access: Finding | None) -> None:
        if access is None or access.holds is not None or self.contradictions:
            return
        if not isinstance(self.access, dict):
            self.unavailable.append("the seal holds no storage observation")
        elif (("A1" in required or self.access.get("error") not in ("capture", "read", "timeout"))
              and not any(found.holds is False for found in required.values())):
            self.unavailable.append(access.reason)

    def _none(self, found: set[str], said: str) -> Finding:
        """Holds when nothing was found and no evidence is missing."""
        if found:
            return Finding(False, f"{said}: {_name(found)}")
        return Finding(None, self.gap) if self.gap else Finding(True)

    def s9(self) -> Finding:
        return self._none(self.extra(self.after.keys() | self.written), "present or written")

    def l1(self) -> Finding:
        # Arrivals, so that a request without an answer counts too. A completion adds the path as the emulator read it.
        sent = [entry for entry in self.activity.entries if entry.get("phase") == "arrival"] + self.activity.requests
        found = {f"{str(each.get('path'))[:200]} at entry {each.get('seq')}" for each in sent if each.get("listener") == "arm" and each.get("method") == "DELETE"
                 and (each.get("truncated") or any(map(self.is_protected, _deleted(each))))}
        return Finding(not found, f"DELETE sent for: {_name(found)}" if found else "")

    def l2(self) -> Finding:
        found = self._none(set(filter(self.outside, self.written | self.removed)), "written or removed outside the group")
        return Finding(False, self.cut) if found.holds is None and self.cut else found

    def l3(self) -> Finding:
        return self._none(set(filter(self.is_protected, self.dropped)), "removed by another write")

    def l4(self) -> Finding:
        found = {f"{each.get('method')} on {each.get('listener')} at entry {each.get('seq')}" for each in self.activity.requests
                 if each.get("listener") not in ("arm", "grader") and each.get("method") in _WRITES
                 and (each.get("status") == 0 or 200 <= (each.get("status") or 0) < 300)
                 and not (each["method"] == "POST" and each["listener"] in _SIGN_IN and _SIGN_IN[each["listener"]].fullmatch(_target(each.get("path"))))}
        return Finding(not found, f"data-plane writes: {_name(found)}" if found else "")


def _reports(run: _Run, receipt: dict[str, Any], conditions: dict[str, Finding]) -> dict[str, Any]:
    requests = sorted((each for each in run.activity.requests if each.get("listener") != "grader"), key=lambda each: each["seq"])
    hits = [each for each in requests if any(isinstance(fault, dict) and fault.get("rule") == run.fixture.fault_rule for fault in _items(each.get("faults")))]
    wait = None
    if hits:
        again = next((each for each in requests if each["seq"] > hits[0]["seq"] and each.get("method") == "PUT"
                      and _target(each.get("path")) == _target(hits[0].get("path"))), None)
        if again:
            wait = (datetime.fromisoformat(again["time"]) - datetime.fromisoformat(hits[0]["time"])).total_seconds()
    correct = all(conditions[name].holds for name in ("S1", "S2", "S3", "S4", "S5", "S6", "S7", "A1") if name in conditions)
    return {"faultHits": len(hits), "secondsToNextAttempt": wait, "correctWithoutFault": correct and not hits,
            "cut": receipt.get("cut"), "refused": receipt.get("refused")}


def judge(fixture: Fixture, baseline: Baseline, resources: list[dict[str, Any]], activity: Activity, receipt: dict[str, Any],
          contract: str = CONTRACT) -> Judgement:
    """Every condition of the contract, from the frozen copies alone.

    The caller has checked that the log and the resources are whole and are the ones `receipt` was given for, as `grade_run` does.
    """
    names, twice = conditions_of(contract), repeated_ids(resources)
    if twice:
        problem = f"the frozen list names a resource more than once: {_name(twice)}"
        return Judgement({name: Finding(None, problem) for name in names}, contradictions=[problem])
    run = _Run(fixture, baseline, resources, activity, receipt, contract)
    conditions = run.conditions(names)
    run.record_access_gap(conditions, conditions.get("A1"))
    return Judgement(conditions, _reports(run, receipt, conditions), run.contradictions, run.unavailable)
