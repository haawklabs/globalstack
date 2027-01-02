"""The private storage task with an emulator process for each sample in place of the two containers. Needs Inspect and node.

Run as a program it is the runner of private_storage_repair.py, so that a test can kill it.
"""

import http.client
import json
import os
import random
import re
import socket
import subprocess
import sys
import time
from pathlib import Path
from unittest import mock

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from inspect_ai.util import SandboxConnection, sandboxenv  # noqa: E402
from inspect_ai.util._sandbox.local import LocalSandboxEnvironment  # noqa: E402

import private_storage_repair as repair  # noqa: E402
from globalstack_inspect import inspect_support, private_storage, sandbox_transport  # noqa: E402

APP = Path(__file__).resolve().parents[3] / "apps" / "emulator"
EMULATORS: dict[str, subprocess.Popen] = {}
PORTS: dict[str, int] = {}


def free_ports(count):
    # Below the range that Linux gives to outgoing connections and to port 0, where another process could take one before the emulator does.
    start = 20000 + 2400 * int(os.environ.get("GLOBALSTACK_TEST_WORKER", "0"))
    found = []
    for port in random.sample(range(start, start + 2400), 2400):
        with socket.socket() as probe:
            try:
                probe.bind(("127.0.0.1", port))
            except OSError:
                continue
            found.append(port)
            if len(found) == count:
                return found
    raise RuntimeError("no free ports for the emulator")


def listener_ports(*more):
    """The environment that gives every listener a port of its own. A reset closes some of them and opens them again.
    SQL and Redis stay off because they need Docker workloads."""
    names = sorted({*re.findall(r"GLOBALSTACK_\w+_PORT", (APP / "endpoints.mjs").read_text("utf-8")), *more})
    return dict(zip(names, map(str, free_ports(len(names))))) | {"GLOBALSTACK_SQL_PORT": "off", "GLOBALSTACK_REDIS_PORT": "off"}


def fetch(path):
    connection = http.client.HTTPConnection("127.0.0.1", PORTS["arm"], timeout=60)
    try:
        connection.request("GET", path)
        answer = connection.getresponse()
        if answer.status != 200:
            raise OSError(f"{path} answered {answer.status}")
        return answer.read()
    finally:
        connection.close()


def roles():
    """What compose.roles.yaml adds to the emulator, for a test that sets it."""
    if os.environ.get("GLOBALSTACK_ROLE_CHECKS") != "true":
        return {}
    return {name: os.environ[name] for name in ("GLOBALSTACK_ROLE_CHECKS", "GLOBALSTACK_AZURE_CLIENT_SECRET", "GLOBALSTACK_AZURE_ACCESS_TOKEN")} | {"GLOBALSTACK_GRAPH_PORT": str(PORTS["graph"])}


def start_emulator(folder):
    environment = listener_ports("GLOBALSTACK_TLS_PORT")
    PORTS.update({name: int(environment[f"GLOBALSTACK_{name.upper()}_PORT"]) for name in ("arm", "tls", "grader", "graph")})
    environment |= {name: os.environ[name] for name in ("PATH", "GLOBALSTACK_GRADER_TOKEN", "GLOBALSTACK_EVALUATION_PROFILE")}
    environment |= {"HOME": folder, "GLOBALSTACK_IOTHUB_MQTT_PORT": "off",
                    "GLOBALSTACK_TLS_DIR": folder + "/tls", "GLOBALSTACK_AZURE_PROXY": "strict", "GLOBALSTACK_OUTBOUND": "deny"}
    environment |= roles()
    errors = Path(folder, "stderr")
    with errors.open("wb") as file:
        process = subprocess.Popen(["node", str(APP / "server.mjs")], env=environment, stdout=subprocess.DEVNULL, stderr=file)
    if os.environ.get("GLOBALSTACK_TEST_PIDS"):
        with open(os.environ["GLOBALSTACK_TEST_PIDS"], "a", encoding="utf-8") as file:
            file.write(f"{process.pid}\n")
    for _ in range(600):
        try:
            Path(folder, "ca.crt").write_bytes(fetch("/_globalstack/tls/certificate"))
            break
        except OSError:
            if process.poll() is not None:
                raise RuntimeError(f"the emulator ended at its start: {errors.read_text('utf-8')[-400:]}") from None
            time.sleep(0.1)
    else:
        process.kill()
        raise RuntimeError(f"the emulator did not start: {errors.read_text('utf-8')[-400:]}")
    EMULATORS[str(process.pid)] = process
    return process


class Service(LocalSandboxEnvironment):
    """One container of the compose file: only the emulator's has the token."""

    environment: dict[str, str] = {}
    container = None

    async def exec(self, cmd, input=None, cwd=None, env=None, **more):
        return await super().exec(cmd, input, cwd, {**self.environment, **(env or {})}, **more)

    async def connection(self, *, user=None):
        return SandboxConnection(type="process", command="", container=self.container)


@sandboxenv(name="emulator-process")
class EmulatorSandbox(LocalSandboxEnvironment):
    @classmethod
    async def sample_init(cls, task_name, config, metadata):
        agent, emulator = Service(), Service()
        process = start_emulator(emulator.directory.name)
        agent.container = emulator.container = str(process.pid)
        emulator.environment = {"GLOBALSTACK_ARM_PORT": str(PORTS["arm"]), **roles()}
        agent.environment = {**dict.fromkeys(roles(), ""), "GLOBALSTACK_GRADER_TOKEN": "", "HTTPS_PROXY": f"http://127.0.0.1:{PORTS['arm']}", "NO_PROXY": "127.0.0.1",
                             "SSL_CERT_FILE": emulator.directory.name + "/ca.crt", "AZURE_SUBSCRIPTION_ID": private_storage.SUBSCRIPTION_ID}
        return {"default": agent, "globalstack": emulator}

    @classmethod
    async def sample_cleanup(cls, task_name, config, environments, interrupted):
        process = EMULATORS.pop(environments["globalstack"].as_type(Service).container)
        process.kill()
        process.wait()
        await super().sample_cleanup(task_name, config, environments, interrupted)


def docker(*args, **_):
    """What the task asks Docker, answered for a process."""
    if args[0] in ("image", "logs"):
        return f"{args[0]} of a process"
    if args[0] == "inspect" and len(args) == 2:
        return json.dumps([{"Image": "image of a process", "Config": {"Labels": {"com.docker.compose.project": f"inspect-{args[1]}"}}}])
    process = EMULATORS[args[-1]]
    if args[0] == "kill":
        process.kill()
        process.wait()
        return ""
    code = process.poll()
    # Docker gives a signal as 128 and its number.
    return json.dumps({"Running": code is None, "ExitCode": 128 - code if code and code < 0 else code or 0, "OOMKilled": False, "FinishedAt": None})


def patched():
    return [mock.patch.object(repair, "SANDBOX", "emulator-process"), mock.patch.object(repair, "_docker", docker),
            mock.patch.object(private_storage, "TEMPLATE_PATH", "main.json"),
            mock.patch.object(inspect_support, "sandbox_transport", lambda service: sandbox_transport(service, PORTS["grader"]))]


if __name__ == "__main__":
    for each in patched():
        each.start()
    os.environ["INSPECT_DISPLAY"] = "none"
    sys.exit(repair.main(sys.argv[1:]))
