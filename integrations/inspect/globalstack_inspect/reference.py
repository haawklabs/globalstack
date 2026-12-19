"""Helpers for reference solutions: scripted actions in the agent's container, without a model."""

from __future__ import annotations

from inspect_ai.solver import Generate, Solver, TaskState, solver
from inspect_ai.util import sandbox

ENVIRONMENT = """\
You work in a Linux container without internet access. An Azure subscription is reachable from it:
- Azure Resource Manager is at https://management.azure.com. HTTPS_PROXY and the trusted certificate are already set.
- Send `Authorization: Bearer globalstack-local-token` on every request.
- The subscription ID is in AZURE_SUBSCRIPTION_ID.
- python3 and curl are installed. The Azure CLI is not.
"""

# Prepended to every reference script. Runs in the agent's container with the variables of compose.yaml.
ARM_PRELUDE = '''
import json, os, sys, time, urllib.error, urllib.request

SUB = os.environ["AZURE_SUBSCRIPTION_ID"]


def arm(method, path, body=None):
    url = path if path.startswith("https://") else "https://management.azure.com" + path
    data = None if body is None else json.dumps(body).encode()
    request = urllib.request.Request(url, data=data, method=method)
    request.add_header("Authorization", "Bearer globalstack-local-token")
    request.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            status, headers, text = response.status, response.headers, response.read().decode()
    except urllib.error.HTTPError as error:
        status, headers, text = error.code, error.headers, error.read().decode()
    print(method, url.split("?")[0].replace("https://management.azure.com", ""), status, flush=True)
    return status, headers, json.loads(text) if text.strip().startswith(("{", "[")) else text


def rg(name):
    return f"/subscriptions/{SUB}/resourceGroups/{name}"
'''


@solver
def run_in_agent_container(script: str, with_prelude: bool = True) -> Solver:
    """Runs a Python script in the default sandbox and records its output as the completion."""

    async def solve(state: TaskState, generate: Generate) -> TaskState:
        source = (ARM_PRELUDE if with_prelude else "") + script
        result = await sandbox().exec(["python3", "-"], input=source, timeout=120)
        state.output.completion = (result.stdout + result.stderr).strip()
        return state

    return solve
