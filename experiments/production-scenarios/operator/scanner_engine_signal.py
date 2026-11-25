"""Signal only the scanner-owned ClamAV process inside its container namespace."""

import hashlib
import json
import os
from pathlib import Path
import re
import signal
import socket
import sys
import time


def inspect_engine(proc_root=Path('/proc')):
    engines = []
    for entry in proc_root.iterdir():
        if not entry.name.isdigit() or int(entry.name) < 2:
            continue
        try:
            if (entry / 'comm').read_text().strip() != 'clamd':
                continue
            command = (entry / 'cmdline').read_bytes()
            args = command.rstrip(b'\0').decode().split('\0')
            assert len(args) == 3 and args[0] == 'clamd' and args[1] == '--foreground'
            config = args[2].removeprefix('--config-file=')
            assert args[2].startswith('--config-file=')
            assert re.fullmatch(r'/tmp/scanner-engine-[A-Za-z0-9_-]+/clamd.conf', config)
            status = (entry / 'stat').read_text().split(') ', 1)[1].split()
            assert (entry / 'status').read_text().split('Uid:', 1)[1].split()[0] == str(os.getuid())
            engines.append({'pid': int(entry.name), 'startTicks': int(status[19]), 'state': status[0],
                            'commandSha256': hashlib.sha256(command).hexdigest(), 'config': config})
        except FileNotFoundError:
            continue
    assert len(engines) == 1, 'Exactly one scanner-owned ClamAV process is required'
    return engines[0]


def ping_engine(config):
    content = Path(config).read_text()
    match = re.search(r'^LocalSocket (/tmp/scanner-engine-[A-Za-z0-9_-]+/clamd.sock)$', content, re.MULTILINE)
    assert match, 'Unexpected ClamAV socket configuration'
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
            client.settimeout(0.5)
            client.connect(match[1])
            client.sendall(b'zPING\0')
            return client.recv(32) == b'PONG\0'
    except OSError:
        return False


def main(payload):
    assert payload['action'] in ['inspect', 'pause', 'resume']
    engine = inspect_engine()
    if payload['action'] != 'inspect':
        for key in ['pid', 'startTicks', 'commandSha256']:
            assert payload['expected'][key] == engine[key], 'Scanner process identity changed'
        descriptor = os.pidfd_open(engine['pid'])
        try:
            current = inspect_engine()
            assert all(current[key] == engine[key] for key in ['pid', 'startTicks', 'commandSha256'])
            signal.pidfd_send_signal(descriptor, signal.SIGSTOP if payload['action'] == 'pause' else signal.SIGCONT)
        finally:
            os.close(descriptor)
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            current = inspect_engine()
            assert current['pid'] == engine['pid'] and current['startTicks'] == engine['startTicks']
            ready = ping_engine(current['config'])
            if payload['action'] == 'pause' and current['state'] in ['T', 't'] and not ready:
                engine = current
                break
            if payload['action'] == 'resume' and current['state'] not in ['T', 't'] and ready:
                engine = current
                break
            time.sleep(0.1)
        else:
            raise RuntimeError('Scanner signal did not reach the required process and socket state')
    ready = ping_engine(engine.pop('config'))
    print('GLOBALSTACK_ENGINE_STATE=' + json.dumps({**engine, 'action': payload['action'], 'socketReady': ready}), flush=True)


if __name__ == '__main__':
    main(json.loads(sys.argv[1]))
