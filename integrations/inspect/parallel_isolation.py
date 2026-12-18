"""A paired Inspect regression. Run directly with two available Docker network slots."""

import asyncio
import os
from pathlib import Path

from inspect_ai import Task, eval
from inspect_ai.dataset import Sample
from inspect_ai.scorer import CORRECT, Score, accuracy, scorer
from inspect_ai.solver import solver
from inspect_ai.util import sandbox

from globalstack_inspect import ensure_grader_token, grader
from globalstack_inspect.reference import ARM_PRELUDE

COMPOSE = str(Path(__file__).with_name("compose.yaml").resolve())
COMMON = '''
from pathlib import Path
file = Path("/workspace/terraform.tfstate")
group = rg("same-group")
deployment = group + "/providers/Microsoft.Resources/deployments/same?api-version=2022-09-01"
account = group + "/providers/Microsoft.Storage/storageAccounts/sameaccount01?api-version=2023-05-01"
'''
DEPLOY = '''
if any(file.parent.iterdir()):
    raise RuntimeError("unexpected workspace contents before deployment")
file.write_text(marker)
assert arm("PUT", group + "?api-version=2022-09-01", {"location":"eastus"})[0] < 300
template = {
    "$schema": "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#",
    "contentVersion": "1.0.0.0",
    "resources": [{"name":"sameaccount01", "type":"Microsoft.Storage/storageAccounts",
                   "apiVersion":"2023-05-01", "location":"eastus", "sku":{"name":"Standard_LRS"},
                   "kind":"StorageV2", "tags":{"sample":marker}, "properties":{}}],
}
assert arm("PUT", deployment, {"properties":{"mode":"Incremental","template":template}})[0] < 300
for _ in range(60):
    if arm("GET", deployment)[2]["properties"]["provisioningState"] == "Succeeded":
        break
    time.sleep(0.5)
else:
    raise RuntimeError("deployment did not converge")
'''
VERIFY = '''
if any(line.split()[1] == '00000000' and line.split()[7] == '00000000'
       for line in Path('/proc/net/route').read_text().splitlines()[1:]):
    raise RuntimeError("agent has a default IPv4 route")
if any(fields[0] == '0' * 32 and fields[1] == '00' and fields[-1] != 'lo'
       for fields in map(str.split, Path('/proc/net/ipv6_route').read_text().splitlines())):
    raise RuntimeError("agent has a default IPv6 route")
if file.read_text() != marker:
    raise RuntimeError("workspace contamination")
status, _, body = arm("GET", account)
if cleared:
    if status != 404:
        raise RuntimeError("reset left the resource behind")
elif status != 200 or body["tags"]["sample"] != marker:
    raise RuntimeError("resource contamination")
'''


async def agent(marker, script, cleared=False):
    source = ARM_PRELUDE + COMMON + f"marker={marker!r}\ncleared={cleared!r}\n" + script
    result = await sandbox().exec(["python3", "-I", "-"], input=source, timeout=75)
    if not result.success:
        raise RuntimeError(result.stderr[-400:])


@solver
def collide():
    barrier = asyncio.Barrier(2)

    async def solve(state, generate):
        marker = state.sample_id
        await agent(marker, DEPLOY)
        await asyncio.wait_for(barrier.wait(), 90)
        await agent(marker, VERIFY)
        await asyncio.wait_for(barrier.wait(), 90)
        if marker == "left" and not (await grader().reset()).get("complete"):
            raise RuntimeError("reset incomplete")
        await asyncio.wait_for(barrier.wait(), 90)
        await agent(marker, VERIFY, marker == "left")
        state.output.completion = "isolated"
        return state
    return solve


@scorer(metrics=[accuracy()])
def isolated():
    async def score(state, target):
        return Score(value=CORRECT if state.output.completion == "isolated" else "I")
    return score


def check(compose=COMPOSE):
    if os.environ.get("GLOBALSTACK_GRADER_URL"):
        raise ValueError("a shared grader cannot be used in this regression")
    ensure_grader_token()
    job = Task(dataset=[Sample(id=name, input="collision") for name in ("left", "right")],
               solver=collide(), scorer=isolated(), sandbox=("docker", compose))
    log, = eval(job, model="mockllm/model", max_samples=2, max_sandboxes=2, fail_on_error=True,
                display="none", log_dir=os.environ.get("INSPECT_LOG_DIR", "logs"))
    if log.status != "success" or len(log.samples or []) != 2 or any(
            s.error or not s.scores or any(v.value != CORRECT for v in s.scores.values()) for s in log.samples):
        raise RuntimeError(log.error.message if log.error else "pair did not complete")
    print("Both samples retained their own workspace and ARM state across a one-sided reset.")


if __name__ == "__main__":
    check()
