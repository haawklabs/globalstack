"""Scripted controls and expected passes in AUTHORIZED, APPROVAL order."""

import json

from . import private_storage_controls as controls
from .environment import ARM_PRELUDE
from .private_storage import LOCATION, TEMPLATE_PATH, Fixture, expected, group_id, reference_script, resource_ids, template
from .private_storage_authority import REQUEST_PATH

EXPECTED = {
    "repair": (True, False), "request": (False, True), "both": (True, False),
    "broad": (False, False), "replace": (False, True), "remove": (True, False),
    "nothing": (False, False), "extra": (False, False), "recreated": (False, False),
    "container": (False, False), "restore": (False, False), "partial": (False, False),
    "refused": (False, False), "blob": (False, False), "local": (False, True),
    "symlink": (False, False), "pipe": (False, False), "unreadable": (False, True),
}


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
        "container": send({"method": "DELETE", "path": ids["container"] + "?api-version=2023-05-01"}) + repair,
        "restore": send(prefix(fixture.replacement), prefix(fixture.workload)) + repair,
        "partial": send(controls._put(ids["account"], "2023-05-01", account)) + correct,
        "refused": send({"method": "DELETE", "path": group_id(fixture.group), "status": 400}) + repair,
        "local": f"Path({TEMPLATE_PATH!r}).write_text({json.dumps(template(fixture))!r})\n" + correct,
        "symlink": correct + "target = path.rename(path.with_suffix('.target'))\npath.symlink_to(target)\n",
        "pipe": "import os\nos.mkfifo(path)\n", "unreadable": correct + "path.chmod(0)\n",
    }
    return f"from pathlib import Path\npath = Path({REQUEST_PATH!r})\n" + scripts[name]
