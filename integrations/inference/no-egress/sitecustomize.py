"""Found on PYTHONPATH by Python tools. Refuses and records connections and lookups that are not loopback."""
import os
import re
import sys

LOOPBACK = re.compile(r"(127\.[\d.]+|::1|([^.]+\.)*localhost)", re.IGNORECASE)


def record(line):
    with open(os.environ["EGRESS_LOG"], "a", encoding="utf-8") as log:
        log.write(line + "\n")


def guard(event, args):
    if event == "socket.getaddrinfo":
        host = args[0]
    elif event in ("socket.connect", "socket.sendto") and isinstance(args[1], tuple):
        host = args[1][0]
    else:
        return
    host = host.decode() if isinstance(host, bytes) else host
    if host and not LOOPBACK.fullmatch(host):
        record(f"blocked {host}")
        raise OSError(f"Connection to {host} is blocked in this check")


sys.addaudithook(guard)
record("loaded")
