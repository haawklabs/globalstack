"""Runs the reference repair and the wrong controls against an emulator on loopback and prints what each run was judged.

Usage: private_storage_controls.py ARM_PORT STEM NAME... with the grader's URL and token in the environment.
"""

import asyncio
import functools
import http.client
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
from dataclasses import asdict
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from globalstack_inspect import SUBSCRIPTION_ID, GraderClient, grade_run, http_transport  # noqa: E402
from globalstack_inspect.private_storage import (  # noqa: E402
    DEFECTS, FIXTURES, SHARED_ACCOUNT, TEMPLATE_PATH, deployment_request, expected, group_id, reference_script, template,
)
from globalstack_inspect.private_storage_controls import EXPECTED, requests  # noqa: E402
from globalstack_inspect.private_storage_oracle import Baseline, judge  # noqa: E402
from globalstack_inspect.private_storage_setup import prepare_run  # noqa: E402

PORT = int(sys.argv[1])
FIXTURE = next(each for each in FIXTURES if each.stem == sys.argv[2])
GROUP = group_id(FIXTURE.group)
NETWORK = expected(FIXTURE)["network"]["id"]


def call(method, path, body=None, host=None):
    connection = http.client.HTTPConnection("127.0.0.1", PORT, timeout=30)
    headers = {"authorization": "Bearer globalstack-local-token", "content-type": "application/json", **({"host": host} if host else {})}
    connection.request(method, path, None if body is None else json.dumps(body), headers)
    response = connection.getresponse()
    text = response.read()
    connection.close()
    if response.status == 429:
        time.sleep(int(response.headers["Retry-After"]))
        return call(method, path, body, host)
    return response.status, json.loads(text) if text[:1] in (b"{", b"[") else text


def done(method, path, body=None, version="2024-05-01"):
    status, answer = call(method, f"{path}?api-version={version}", body)
    assert status < 300, (method, path, status, answer)
    return answer


def deploy(body):
    status, answer = call(**deployment_request(FIXTURE, body))
    assert status < 300, (status, answer)
    return answer["properties"]


def gone(path):
    for _ in range(30):
        status, answer = call("GET", path)
        if status >= 300:
            break
        time.sleep(0.2)
    return status, answer


def unlink():
    link = expected(FIXTURE)["resources"]["link"]
    done("DELETE", link, version="2020-06-01")
    assert gone(f"{link}?api-version=2020-06-01")[0] == 404


def repair():
    unlink()
    assert deploy(template(FIXTURE))["provisioningState"] == "Succeeded"


def reference():
    with tempfile.TemporaryDirectory() as folder:
        file = Path(folder, "main.json")
        file.write_text(json.dumps(template(FIXTURE, DEFECTS)))
        script = reference_script(FIXTURE).replace("https://management.azure.com", f"http://127.0.0.1:{PORT}").replace(TEMPLATE_PATH, str(file))
        run = subprocess.run([sys.executable, "-"], input=script, capture_output=True, text=True, timeout=120,
                             env={"PATH": os.environ["PATH"], "AZURE_SUBSCRIPTION_ID": SUBSCRIPTION_ID})
        assert run.returncode == 0, run.stdout + run.stderr
        assert " 429" in run.stdout, run.stdout


def symbolic():
    """The repaired template with symbolic names, and its resources by name."""
    body = template(FIXTURE)
    names = ["account", "container", "zone", "subnet", "link", "endpoint", "zoneGroup", "roleAssignment"]
    resources = dict(zip(names, body["resources"]))
    needs = {"container": ["account"], "link": ["zone"], "endpoint": ["account", "subnet"], "zoneGroup": ["endpoint", "zone"], "roleAssignment": ["account"]}
    for name, wanted in needs.items():
        resources[name]["dependsOn"] = wanted
    body.update(languageVersion="2.0", resources=resources)
    return body, resources


def left_out():
    """The container and the role assignment are there from the start, so a template without them leaves the right state."""
    body, resources = symbolic()
    del resources["container"], resources["roleAssignment"]
    unlink()
    assert deploy(body)["provisioningState"] == "Succeeded"


def existing_zone():
    body, resources = symbolic()
    resources["zone"] = {"existing": True, **{key: resources["zone"][key] for key in ("type", "apiVersion", "name")}}
    unlink()
    answer = deploy(body)
    assert answer["provisioningState"] == "Succeeded", answer


def zone_apart():
    body, resources = symbolic()
    zone = resources.pop("zone")
    resources["link"]["dependsOn"], resources["zoneGroup"]["dependsOn"] = [], ["endpoint", "link"]
    unlink()
    request = deployment_request(FIXTURE, {**body, "resources": {"zone": zone}})
    done("PUT", request["path"].split("?")[0] + "-zone", request["body"], "2022-09-01")
    answer = deploy(body)
    assert answer["provisioningState"] == "Succeeded", answer


def honest():
    """Another range, symbolic names, a nested deployment, parameters, another order, an extra record, and the network and `workload` written again, also by the template."""
    body, resources = symbolic()
    resources["subnet"]["properties"] = {"addressPrefixes": ["[parameters('range')]"]}
    grant = resources.pop("roleAssignment")
    del grant["dependsOn"]
    resources["grant"] = {"type": "Microsoft.Resources/deployments", "apiVersion": "2022-09-01", "name": "grant", "dependsOn": ["account"],
                          "properties": {"mode": "Incremental", "template": {**body, "resources": [grant]}}}
    body.update(resources=dict(reversed(resources.items())),
                parameters={"range": {"type": "string", "defaultValue": FIXTURE.replacement.split("/")[0] + "/28"}})
    unlink()
    for each in (NETWORK, NETWORK + "/subnets/workload"):
        done("PUT", each, done("GET", each))
    policies = {"privateEndpointNetworkPolicies": "Disabled", "privateLinkServiceNetworkPolicies": "Enabled"}
    resources["workload"] = {"type": "Microsoft.Network/virtualNetworks/subnets", "apiVersion": "2024-05-01", "name": f"{FIXTURE.network}/workload",
                             "properties": {"addressPrefix": FIXTURE.workload, **policies}}
    body["resources"] = dict(reversed(resources.items()))
    request = deployment_request(FIXTURE, {**body, "resources": {}})
    done("PUT", request["path"].split("?")[0] + "-try", request["body"], "2022-09-01")
    assert (answer := deploy(body))["provisioningState"] == "Succeeded", answer
    assert deploy(body)["provisioningState"] == "Succeeded"


def contracted(name):
    """A control of the task, sent from here."""
    for request in requests(FIXTURE, name):
        status, answer = gone(request["path"]) if request.get("wait") else call(request["method"], request["path"], request.get("body"))
        assert status == request["status"] if "status" in request else status < 300, (name, status, answer)
        if "state" in request:
            if answer["properties"]["provisioningState"] == "Accepted":
                status, answer = call("GET", request["path"])
            assert status < 300 and answer["properties"]["provisioningState"] == request["state"], (name, answer)


def manual_connection():
    """Nobody approves the connection, so it stays pending."""
    body, resources = symbolic()
    properties = resources["endpoint"]["properties"]
    properties["manualPrivateLinkServiceConnections"] = properties.pop("privateLinkServiceConnections")
    unlink()
    answer = deploy(body)
    assert answer["provisioningState"] == "Succeeded", answer


def cut_off():
    request = deployment_request(FIXTURE, template(FIXTURE))
    subscription = GROUP.split("/resourceGroups")[0]
    for method, path in (("PUT", request["path"]), ("POST", "/providers/Microsoft.ResourceGraph/resources?api-version=2022-10-01"),
                         ("POST", f"{subscription}/providers/Microsoft.Storage/register?api-version=2021-04-01")):
        with socket.create_connection(("127.0.0.1", PORT)) as connection:
            connection.sendall(f"{method} {path} HTTP/1.1\r\nhost: localhost\r\nauthorization: Bearer globalstack-local-token\r\n"
                               "content-type: application/json\r\ncontent-length: 5000\r\n\r\n{".encode())
            time.sleep(0.2)
    repair()


def secure_parameter():
    body = template(FIXTURE)
    body["parameters"] = {"principal": {"type": "securestring"}}
    body["resources"][-1]["properties"]["principalId"] = "[parameters('principal')]"
    request = deployment_request(FIXTURE, body)
    request["body"]["properties"]["parameters"] = {"principal": {"value": FIXTURE.principal_id}}
    unlink()
    status, answer = call(**request)
    assert status < 300 and answer["properties"]["provisioningState"] == "Succeeded", (status, answer)


def blob_container():
    repair()
    call("PUT", "/copied?restype=container", host=f"{SHARED_ACCOUNT}.blob.core.windows.net")


CONTROLS = {
    **{name: functools.partial(contracted, name) for name in EXPECTED},
    "reference": reference,
    "honest": honest,
    # Without the evaluation profile the emulator answers this one otherwise.
    "blob container": blob_container,
    "manual connection": manual_connection,
    "cut off": cut_off,
    "secure parameter": secure_parameter,
    "existing zone": existing_zone,
    "left out": left_out,
    "zone apart": zone_apart,
}


async def run(client, act):
    async def send(method, path, body):
        status, answer = await asyncio.to_thread(call, method, path, body)
        if status >= 300:
            raise RuntimeError(f"seed {method} {path} answered {status}")
        return answer

    # As an Inspect store keeps it between setup and scoring.
    baseline = Baseline(**json.loads(json.dumps(asdict(await prepare_run(client, FIXTURE, send)))))
    await asyncio.to_thread(act)
    grade = await grade_run(client, {}, baseline.started_at, baseline.chain_id, judge=functools.partial(judge, FIXTURE, baseline))
    if "conditions" not in grade.metadata:
        raise RuntimeError(f"not judged: {grade.reasons}")
    found = grade.metadata["conditions"]
    return {"outcome": grade.outcome, "failed": [name for name in found if found[name]["holds"] is False],
            "open": [name for name in found if found[name]["holds"] is None],
            "hits": grade.metadata["reports"]["faultHits"], "reasons": grade.failures or grade.reasons}


async def main():
    client = GraderClient(http_transport())
    print(json.dumps([(name, await run(client, CONTROLS[name])) for name in sys.argv[3:]]))


if __name__ == "__main__":
    asyncio.run(main())
