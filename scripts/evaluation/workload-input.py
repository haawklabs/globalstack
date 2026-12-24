"""Exercise the Linux workload input policy in disposable network namespaces."""

from contextlib import contextmanager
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


@contextmanager
def interface_listener(bridge):
    # The nftables socket wildcard expression needs a listener without a
    # specific local IP. Restrict ingress to this fixture's veth before listen.
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as server:
        device = bridge.encode("ascii")
        server.setsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, device + b"\0")
        if server.getsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, 16).rstrip(b"\0") != device:
            raise RuntimeError("test listener is not restricted to its veth")
        # Linux allocates an ephemeral port when listen starts on an unbound socket.
        server.listen()
        server.settimeout(3)
        address, port = server.getsockname()
        if address != "0.0.0.0" or not port:
            raise RuntimeError("expected a wildcard address and an allocated port")
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=1):
                raise RuntimeError("test listener accepted a loopback connection")
        except ConnectionRefusedError:
            pass
        yield server, port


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


@contextmanager
def callback_group():
    # Open the unrelated socket first. Both subsequent sockets belong to
    # the callback group, so the wildcard restriction is tested separately.
    group = Path("/sys/fs/cgroup/globalstack")
    origin = next(line[3:] for line in Path("/proc/self/cgroup").read_text().splitlines() if line.startswith("0::"))
    if origin.split("/")[1] == "globalstack":
        raise RuntimeError("run the fixture outside the callback cgroup")
    (group / "cgroup.procs").write_text("0")
    try:
        yield
    finally:
        (Path("/sys/fs/cgroup") / origin.lstrip("/") / "cgroup.procs").write_text("0")


def worker():
    print("ready", flush=True)
    role, port = input().split()
    run("ip", "addr", "add", WORKER + "/24", "dev", "worker")
    run("ip", "link", "set", "worker", "up")
    with listen(WORKER, 7313) as server:
        print("online", flush=True)
        receive(server)
    probe(HOST, 7311, role != "backend")
    probe(HOST, 7312, role == "control")
    probe(HOST, int(port), role == "control")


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
        with (listen(HOST, 7312) as unrelated, callback_group(),
              listen(HOST, 7311) as explicit, interface_listener(bridge) as (wildcard, port)):
            print(role, port, file=child.stdin, flush=True)
            if child.stdout.readline().strip() != "online":
                raise RuntimeError("worker listener unavailable")
            probe(WORKER, 7313, True)
            if role != "backend":
                receive(explicit)
            if role == "control":
                receive(unrelated)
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
        group = Path("/sys/fs/cgroup/globalstack")
        created = not group.exists()
        if created:
            group.mkdir()
        try:
            run("unshare", "--net", sys.executable, "-I", __file__, "host", parent)
        finally:
            if created:
                group.rmdir()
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
