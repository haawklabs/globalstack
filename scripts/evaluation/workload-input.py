"""Exercise the Linux workload input policy in disposable network namespaces."""

import os
from pathlib import Path
import socket
import subprocess
import sys

RULES = Path(__file__).resolve().parents[2] / "docs/security/workload-input.nft"
HOST, WORKER = "192.0.2.1", "192.0.2.2"


def run(*args):
    subprocess.run(args, check=True, timeout=30)


def listen(address, port):
    server = socket.socket()
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind((address, port))
    server.listen()
    server.settimeout(3)
    return server


def probe(address, port, allowed):
    try:
        with socket.create_connection((address, port), timeout=0.8) as client:
            if not allowed:
                raise RuntimeError(f"unexpected connection to {address}:{port}")
            client.sendall(b"ok")
    except TimeoutError:
        if allowed:
            raise


def receive(server):
    with server.accept()[0] as client:
        client.settimeout(3)
        if client.recv(2) != b"ok":
            raise RuntimeError("missing test payload")


def worker():
    print("ready", flush=True)
    role = input()
    run("ip", "addr", "add", WORKER + "/24", "dev", "worker")
    run("ip", "link", "set", "worker", "up")
    with listen(WORKER, 7313) as server:
        print("online", flush=True)
        receive(server)
    probe(HOST, 7311, role != "backend")
    probe(HOST, 7312, role == "control")


def exercise(role, bridge):
    child = subprocess.Popen(
        ["unshare", "--net", sys.executable, "-I", __file__, "worker"],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
    )
    try:
        if child.stdout.readline().strip() != "ready":
            raise RuntimeError("worker namespace unavailable")
        run("ip", "link", "add", bridge, "type", "veth", "peer", "name",
            "worker", "netns", str(child.pid))
        run("ip", "addr", "add", HOST + "/24", "dev", bridge)
        run("ip", "link", "set", bridge, "up")
        with listen(HOST, 7311) as explicit, listen("0.0.0.0", 7312) as wildcard:
            print(role, file=child.stdin, flush=True)
            if child.stdout.readline().strip() != "online":
                raise RuntimeError("worker listener unavailable")
            probe(WORKER, 7313, True)
            if role != "backend":
                receive(explicit)
            if role == "control":
                receive(wildcard)
            if child.wait(timeout=8):
                raise RuntimeError(f"{role} policy failed")
    finally:
        if child.poll() is None:
            child.kill()
        child.wait()
    print(role, "passed", flush=True)


if __name__ == "__main__":
    if len(sys.argv) == 1:
        # Never load rules in the calling network namespace.
        parent = os.readlink("/proc/self/ns/net")
        run("unshare", "--net", sys.executable, "-I", __file__, "host", parent)
    elif sys.argv[1] == "worker":
        worker()
    elif sys.argv[1] == "host":
        if (os.readlink("/proc/self/ns/net") == sys.argv[2]
                or os.readlink("/proc/self/ns/net") == os.readlink("/proc/1/ns/net")
                or socket.if_nameindex() != [(1, "lo")]):
            raise RuntimeError("expected a fresh network namespace")
        run("ip", "link", "set", "lo", "up")
        exercise("control", "gsw-a-000000001")
        run("nft", "-f", str(RULES))
        exercise("platform", "gsw-a-000000002")
        exercise("backend", "gsw-s-000000003")
    else:
        raise SystemExit("run without arguments")
