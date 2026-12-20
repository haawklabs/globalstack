"""Run at repository root. Emit individual wall-clock samples in nanoseconds."""
import asyncio
import http.client
import json
import os
import secrets
from time import perf_counter_ns, sleep

from globalstack_inspect import GraderClient, SUBSCRIPTION_ID
from globalstack_inspect.local_grader import local_transport
from globalstack_inspect.restore import restore_for_task
from soak import script


def seed(port):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    group = f"/subscriptions/{SUBSCRIPTION_ID}/resourceGroups/measure"

    def put(path, version, **fields):
        conn.request("PUT", f"{group}{path}?api-version={version}",
                     json.dumps(dict(location="eastus", **fields)),
                     {"Authorization": "Bearer globalstack-local-token", "Content-Type": "application/json"})
        response = conn.getresponse()
        response.read()
        if response.status not in (200, 201, 202):
            raise RuntimeError((path, response.status))

    try:
        put("", "2022-09-01")
        # Poll asynchronous creates before sampling.
        for i in range(50):
            put(f"/providers/Microsoft.Storage/storageAccounts/measure{i}", "2023-05-01",
                kind="StorageV2", sku={"name": "Standard_LRS"}, properties={})
            put(f"/providers/Microsoft.Network/virtualNetworks/v{i}", "2023-09-01",
                properties={"addressSpace": {"addressPrefixes": [f"10.{i}.0.0/16"]}})
            put(f"/providers/Microsoft.Network/networkSecurityGroups/n{i}", "2023-09-01", properties={})
            put(f"/providers/Microsoft.ManagedIdentity/userAssignedIdentities/u{i}", "2023-01-31", properties={})
        for i in range(50):
            for _ in range(60):
                conn.request("GET", f"{group}/providers/Microsoft.Storage/storageAccounts/measure{i}"
                             "?api-version=2023-05-01", headers={"Authorization": "Bearer globalstack-local-token"})
                if json.loads(conn.getresponse().read())["properties"]["provisioningState"] == "Succeeded":
                    break
                sleep(0.1)
            else:
                raise TimeoutError("storage provisioning")
    finally:
        conn.close()


async def measure(run):
    token = secrets.token_hex(32)
    child = await asyncio.create_subprocess_exec(
        "node", "--input-type=module", "-e", script, stdin=-1, stdout=-1,
        env=dict(PATH=os.environ["PATH"], GLOBALSTACK_GRADER_TOKEN=token))
    try:
        ports = json.loads(await asyncio.wait_for(child.stdout.readline(), 30))
        client = GraderClient(local_transport(ports["grader"], token))
        seed(ports["arm"])
        baseline = await client.resources()
        if len(baseline) != 201:
            raise RuntimeError(len(baseline))
        for sample in range(30):
            start = perf_counter_ns()
            await client.save_snapshot("seed")
            saved = perf_counter_ns()
            result = await client.reset(True)
            reset = perf_counter_ns()
            if (not result["complete"] or result["warnings"] or result["interruptedRequests"]
                    or await client.resources()):
                raise RuntimeError("incomplete reset")
            before = perf_counter_ns()
            await restore_for_task(client, "seed", {"resources"})
            restored = perf_counter_ns()
            if await client.resources() != baseline:
                raise RuntimeError("resource mismatch")
            await client.delete_snapshot("seed")
            if await client.snapshots():
                raise RuntimeError("snapshot retained")
            print(json.dumps(dict(run=run, sample=sample, save_ns=saved-start,
                                  reset_ns=reset-saved, restore_ns=restored-before)), flush=True)
    finally:
        child.stdin.close()
        await asyncio.wait_for(child.wait(), 15)


if __name__ == "__main__":
    for run in range(3):
        asyncio.run(measure(run))
