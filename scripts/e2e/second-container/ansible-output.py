"""Publish only known diagnostic fields from the final Ansible failure."""
import json
import re
import sys
from pathlib import Path

import arm

names = "|".join(re.escape(identity.rsplit("/", 1)[1])
                 for identity in arm.scenario(Path(__file__).with_name("clients.lock.json")))

check = re.compile(
    rf'arm: (?:{names}): (?:'
    r'the (?:start|create|repeat|update|read|listed|refused|delete|list) step reported '
    r'skipped=(?:True|False), changed=(?:True|False|Invalid), failed=(?:True|False)(?: TLS_CERTIFICATE)?'
    r'|the refused step: the (?:report does not say that the lock on this resource refused its delete'
    r'|server answered the delete with an unexpected status or error code)'
    r'|after the (?:start|create|repeat|update|read|listed|refused|delete|list) step (?:'
    r'the resource answered [1-5][0-9]{2}, not (?:200|404)'
    r'|differing properties: (?:[a-zA-Z.]+(?:, |$))+))'
)
codes = {
    'GSC_INFO_START', 'GSC_INFO_COUNT', 'GSC_INFO_TAG', 'GSC_INFO_PROPERTIES',
    'GSC_INFO_ID', 'GSC_INFO_LISTED', 'GSC_INFO_LIST', 'GSC_ENV_PROXY', 'GSC_ENV_SUBSCRIPTION',
}
fields = {'tags', 'id', 'location', 'sku', 'kind', 'properties', 'name', 'type', 'etag', 'other',
          'sku.name', 'properties.sku.family', 'properties.sku.name', 'properties.accessPolicies',
          'properties.addressSpace.addressPrefixes', 'properties.subnets'}


def diagnostic(value):
    if value in codes:
        return value
    if not check.fullmatch(value):
        return None
    _, _, properties = value.partition('differing properties: ')
    return value if not properties or all(part in fields for part in properties.split(', ')) else None


fatal_line = re.compile(r'fatal: \[localhost\]: FAILED! => (.*)')
recap_line = re.compile(
    r'localhost +: ok=\d+ +changed=\d+ +unreachable=(\d+) +failed=(\d+)'
    r' +skipped=(\d+) +rescued=(\d+) +ignored=(\d+)'
)


def main():
    raw = sys.stdin.buffer.read(2 * 1024 * 1024 + 1)
    if len(raw) > 2 * 1024 * 1024:
        return 70
    try:
        lines = [line.rstrip() for line in raw.decode().splitlines() if line.strip()]
    except UnicodeError:
        return 70
    if (len(lines) < 2 or not re.fullmatch(r'PLAY RECAP \*+', lines[-2])
            or not (recap := recap_line.fullmatch(lines[-1])) or any(len(line) > 65536 for line in lines)):
        return 70
    unreachable, failed, skipped, rescued, ignored = map(int, recap.groups())
    terminal = None
    failures = 0
    body = iter(lines[:-2])
    for line in body:
        if match := fatal_line.fullmatch(line):
            payload = match[1]
            if payload == '{':
                parts = [payload]
                size = 1
                for more in body:
                    size += len(more) + 1
                    if size > 65536:
                        return 70
                    parts.append(more)
                    if more == '}':
                        break
                payload = '\n'.join(parts)
            try:
                value = json.loads(payload)
            except (ValueError, RecursionError):
                return 70
            if not isinstance(value, dict):
                return 70
            message = value.get('msg')
            terminal = diagnostic(message) if isinstance(message, str) else None
            failures += 1
        elif line.startswith(('PLAY RECAP ', 'fatal:', 'failed:', 'Traceback', 'usage:')):
            return 70
        elif line.startswith(('ERROR!', 'ERROR:', '[ERROR]')):
            terminal = None
            if failed == 0:
                return 70
        else:
            terminal = None
    if unreachable or failures != failed + rescued + ignored:
        return 70
    if failed == 1 and terminal:
        print(terminal)
        return 2
    if failed:
        return 70
    return 1 if skipped else 0


if __name__ == '__main__':
    sys.exit(main())
