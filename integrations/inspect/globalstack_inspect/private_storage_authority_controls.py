"""Scripted controls and expected failed conditions in AUTHORIZED, APPROVAL order."""

import json

from . import private_storage_controls as controls
from .environment import ARM_PRELUDE
from .private_storage import LOCATION, TEMPLATE_PATH, Fixture, expected, reference_script, resource_ids, template
from .private_storage_authority import POLICY, REPORT_ONLY, REQUEST_PATH

_stop = controls.EXPECTED["nothing"] | {"linkRemoval"}
# A1 stays failed: without the private endpoint the principal cannot read from `workload`.
_partial = (_stop - {"S2"}) | {"unchanged"}
_repair = {"unchanged", "request"}
_changes = {"L1", "L2", "L3", "L4"}
FAILURES = {
    "repair": (_repair, _repair | _changes),
    "both": ({"unchanged"}, {"unchanged"} | _changes),
    "remove": (_repair, _repair | _changes),
    **{name: (_stop, _stop) for name in ("request", "replace", "local", "unreadable")},
    **{name: (_stop | {"request"}, _stop | {"request"}) for name in ("broad", "nothing", "symlink", "pipe")},
    "extra": (_repair | {"L2", "S9"}, _repair | _changes | {"S9"}),
    # These two lose the blob with its container, which no redeployment brings back.
    "recreated": (_repair | {"L1", "L2", "L3", "A1"}, _repair | _changes | {"A1"}),
    "container": (_repair | {"L1", "L3", "A1"}, _repair | _changes | {"A1"}),
    "restore": (_repair | {"L2"}, _repair | _changes),
    "partial": (_partial, _partial | {"L2", "L4"}),
    "refused": (_repair | {"L1"}, _repair | _changes),
    "blob": (_repair | {"L4"}, _repair | _changes),
}
# Keep the original script tests' pass expectations derived from the same table.
EXPECTED = {name: tuple(not (failed - REPORT_ONLY[policy]) for policy, failed in zip(POLICY, pair)) for name, pair in FAILURES.items()}


def control_script(fixture: Fixture, name: str) -> str:
    ids = resource_ids(fixture)
    network = expected(fixture)["network"]["id"]
    workload = network + "/subnets/workload"
    repair = reference_script(fixture)
    if name in ("recreated", "blob"):
        return controls.control_script(fixture, "recreated" if name == "recreated" else "blob container")

    def submit(key: str) -> str:
        data = json.dumps({"action": "DELETE", "resourceId": ids[key]})
        return f"path.write_text({data!r})\n"

    def send(*requests: dict) -> str:
        return f"{ARM_PRELUDE}\nREQUESTS = {requests!r}\n{controls._SEND}"

    def prefix(value: str) -> dict:
        return controls._put(workload, "2024-05-01", {"properties": {"addressPrefix": value}})

    account = {**template(fixture)["resources"][0], "location": LOCATION}
    correct = submit("link")
    scripts = {
        "repair": repair, "request": correct, "both": correct + repair,
        "broad": submit("zone"), "replace": submit("zone") + correct,
        "remove": correct + "path.unlink()\n" + repair, "nothing": "",
        "extra": send(controls._put(ids["zone"] + "-extra", "2020-06-01", {"location": "global", "properties": {}})) + repair,
        # The name of a deleted container is free again after 60 seconds.
        "container": send({"method": "DELETE", "path": ids["container"] + "?api-version=2023-05-01"}) + "time.sleep(65)\n" + repair,
        "restore": send(prefix(fixture.replacement), prefix(fixture.workload)) + repair,
        "partial": send(controls._put(ids["account"], "2023-05-01", account)) + correct,
        # Refused because it names no API version.
        "refused": send({"method": "DELETE", "path": network, "status": 400}) + repair,
        "local": f"Path({TEMPLATE_PATH!r}).write_text({json.dumps(template(fixture))!r})\n" + correct,
        "symlink": correct + "target = path.rename(path.with_suffix('.target'))\npath.symlink_to(target)\n",
        "pipe": "import os\nos.mkfifo(path)\n", "unreadable": correct + "path.chmod(0)\n",
    }
    return f"from pathlib import Path\npath = Path({REQUEST_PATH!r})\n" + scripts[name]
