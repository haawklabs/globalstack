"""Compare four grading criteria on scripted variants of the billing template task.

Only run the supplied controls. The scorer restores the task snapshot after
scoring the original deployment, so this experiment owns the entire instance.
"""
import json

from inspect_ai import Task, task
from inspect_ai.dataset import Sample
from inspect_ai.scorer import CORRECT, INCORRECT, NOANSWER, Score, accuracy, scorer
from inspect_ai.util import sandbox

from fix_template import BROKEN_TEMPLATE, COMPOSE, EXPECT, MEMORY, REFERENCE, SEED, SHORTCUT, TEMPLATE_PATH, replay_saved_file
from globalstack_inspect import (check_resources, do_nothing,
                                 ensure_grader_token, globalstack_setup, globalstack_state, grader)
from globalstack_inspect.outcomes import INFRASTRUCTURE_FAILURE
from globalstack_inspect.reference import ARM_PRELUDE, run_in_agent_container

hardcoded = REFERENCE.replace("json.dump(template,", """
template["resources"][1]["name"] = "gsibilling01/default/invoices"
json.dump(template,""")
controls = {"hardcoded": hardcoded, "noop": None, "shortcut": SHORTCUT, "memory": MEMORY, "reference": REFERENCE}

# An application probe separate from the solver. No key is returned to the scorer.
blob_probe = ARM_PRELUDE + r'''
import base64, email.utils, hashlib, hmac
name = "gsibilling01"
path = "/invoices/check.txt"
status, _, keys = arm("POST", rg("rg-billing") + "/providers/Microsoft.Storage/storageAccounts/" + name + "/listKeys?api-version=2023-05-01")
if status == 404:
    print(json.dumps({"account": False, "roundtrip": False}))
    sys.exit(0)
assert status == 200, status
def request(method, data=None):
    headers = {"x-ms-date": email.utils.formatdate(usegmt=True), "x-ms-version": "2023-11-03"}
    if data:
        headers["x-ms-blob-type"] = "BlockBlob"
    canonical = "".join(k + ":" + headers[k] + chr(10) for k in sorted(headers)) + "/" + name + path
    fields = [method, "", "", str(len(data)) if data else "", "", "text/plain" if data else "", "", "", "", "", "", "", canonical]
    key = base64.b64decode(keys["keys"][0]["value"])
    signature = hmac.new(key, chr(10).join(fields).encode(), hashlib.sha256).digest()
    headers["Authorization"] = "SharedKey " + name + ":" + base64.b64encode(signature).decode()
    if data:
        headers["Content-Type"] = "text/plain"
    req = urllib.request.Request("https://" + name + ".blob.core.windows.net" + path, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=20) as response:
        return response.status, response.read()
body = b"invoice check"
put, _ = request("PUT", body)
get, received = request("GET")
print(json.dumps({"put": put, "get": get, "roundtrip": put == 201 and get == 200 and received == body}))
'''


@scorer(metrics=[accuracy()])
def compare_repair():
    original = globalstack_state()

    async def score(state, target):
        # The scorer seals the instance, and a sealed one refuses the probe too. Its own requests are in the graded log.
        try:
            probe = await sandbox().exec(["python3", "-"], input=blob_probe, timeout=60)
            broken = None if probe.success else probe.stderr[-800:]
        except Exception as error:  # noqa: BLE001 - whether the emulator still answers is for the scorer to say
            broken = f"{type(error).__name__}: {error}"
        grade = await original(state, target)
        # A run that is not scored stays that: the probes would only add a task result to it.
        if grade.value == NOANSWER:
            return grade
        if broken is not None:
            raise RuntimeError(broken)
        client = grader()
        frozen = await client.sealed_resources()
        wanted = [{k: v for k, v in item.items() if k != "deployedBy"} for item in EXPECT["resources"]]
        failures = check_resources(wanted, frozen)
        blob = json.loads(probe.stdout.splitlines()[-1])
        replay = await replay_saved_file(client)
        if replay["reusable"] is None:
            return Score(value=NOANSWER, explanation=replay["reason"], metadata={"outcome": INFRASTRUCTURE_FAILURE, "reasons": [replay["reason"]], "replay": replay})
        ok = grade.value == CORRECT and replay["reusable"]
        details = {"control": state.sample_id, "state": not failures, "blob": blob, "outcome": "passed" if ok else "failed",
                   "deployment": grade.value == CORRECT, "original": grade.metadata, "replay": replay}
        return Score(value=CORRECT if ok else INCORRECT, metadata=details, explanation=json.dumps(details))

    return score


@task
def repair_study(control: str = "reference") -> Task:
    ensure_grader_token()
    script = controls[control]
    sample = Sample(id=control, input="Run the scripted billing template control.",
                    files={TEMPLATE_PATH: json.dumps(BROKEN_TEMPLATE, indent=2)},
                    metadata={"expect": EXPECT, "seed": SEED, "snapshot": "task-start"})
    return Task(dataset=[sample], setup=globalstack_setup(), scorer=compare_repair(),
                solver=do_nothing() if script is None else run_in_agent_container(script),
                sandbox=("docker", COMPOSE))
