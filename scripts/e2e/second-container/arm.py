"""Reads, locks and cleans up through the management API, independently of the client under test."""
import json
import os
import sys
import tempfile
import time
import urllib.request
from urllib.error import HTTPError

# What each lifecycle step must report as changed, and what must be stored afterwards. Every client's lifecycle follows this table.
STEPS = {
    'start': (False, 'gone'),
    'create': (True, 'initial'),
    'repeat': (False, 'same'),
    'update': (True, 'updated'),
    'read': (False, 'same'),
    'refused': (False, 'same'),  # A delete under a lock, which also has to fail with ScopeLocked.
    'delete': (True, 'gone'),
    'list': (False, 'gone'),
}
RECORD = os.path.join(tempfile.gettempdir(), 'lifecycle.json')


def call(method, url, expect=(200,), body=None):
    if url.startswith('/'):
        url = os.environ['GLOBALSTACK_ENDPOINT'] + url
    # The local identity is public, and this bearer is only used for the test's own setup and reads.
    request = urllib.request.Request(url, method=method, data=None if body is None else json.dumps(body).encode(),
                                     headers={'authorization': 'Bearer globalstack-local-token', 'content-type': 'application/json'})
    try:
        response = urllib.request.urlopen(request, timeout=30)
    except HTTPError as error:
        response = error
    with response:
        text = response.read()
        if response.status not in expect:
            sys.exit(f'arm: {method} {url} answered {response.status}, expected {" or ".join(map(str, expect))}')
        return json.loads(text) if text else None, response.headers


def lock(resource):
    return f'{resource}/providers/Microsoft.Authorization/locks/keep?api-version=2020-05-01'


def purge(location, name):
    """Frees the name of a soft-deleted vault."""
    deleted = f'/subscriptions/{os.environ["AZURE_SUBSCRIPTION_ID"]}/providers/Microsoft.KeyVault/locations/{location}/deletedVaults/{name}'
    call('GET', f'{deleted}?api-version=2023-07-01')
    _, headers = call('POST', f'{deleted}/purge?api-version=2023-07-01', (202,))
    operation = headers['location']
    if not operation.startswith((os.environ['GLOBALSTACK_ENDPOINT'] + '/', 'https://management.azure.com/')):
        sys.exit(f'arm: the purge operation has an unexpected address: {operation}')
    for _ in range(60):
        status = call('GET', operation)[0]['status']
        if status in ('Succeeded', 'Failed', 'Canceled'):
            break
        time.sleep(1)
    if status != 'Succeeded':
        sys.exit(f'arm: the purge ended as {status}')
    call('GET', f'{deleted}?api-version=2023-07-01', (404,))


def records():
    try:
        with open(RECORD) as file:
            return json.load(file)
    except FileNotFoundError:
        return {}


def settled(url):
    """The stored resource, once no operation on it is still running."""
    for _ in range(60):
        stored = call('GET', url)[0]
        if stored.get('properties', {}).get('provisioningState') in (None, 'Succeeded', 'Failed', 'Canceled'):
            return stored
        time.sleep(1)
    sys.exit(f'arm: {url} is still being provisioned')


def step(name, resource, version):
    """Checks one step: the client's report, as JSON on stdin, and the complete stored resource."""
    changed, after = STEPS[name]
    label = resource.rsplit('/', 1)[1]
    record = records()
    entry = record.setdefault(label, {'done': [], 'stored': None})
    if entry['done'] != list(STEPS)[:list(STEPS).index(name)]:
        sys.exit(f'arm: {label}: the {name} step came after: {", ".join(entry["done"]) or "nothing"}')
    report = json.load(sys.stdin)
    skipped, failed, message = bool(report.get('skipped')), bool(report.get('failed')), str(report.get('msg', ''))
    refused = name == 'refused'
    if (skipped, report.get('changed'), failed) != (False, changed, refused) or refused and 'ScopeLocked' not in message:
        sys.exit(f'arm: {label}: the {name} step reported skipped={skipped}, changed={report.get("changed")}, failed={failed} {message[:300]}')
    url, stored = f'{resource}?api-version={version}', None
    if after == 'gone':
        call('GET', url, (404,))
    else:
        stored = settled(url)
        expected = entry['stored'] if after != 'initial' else {**stored, 'tags': {'stage': 'initial'}}
        if after == 'updated':
            expected = {**expected, 'tags': {**expected['tags'], 'stage': 'updated'}}
        differs = [f'{key} is {json.dumps(stored.get(key))}, expected {json.dumps(expected.get(key))}'
                   for key in sorted({*stored, *expected}) if stored.get(key) != expected.get(key)]
        if differs:
            sys.exit(f'arm: {label}: after the {name} step {"; ".join(differs)[:600]}')
    entry['done'].append(name)
    entry['stored'] = stored
    with open(RECORD, 'w') as file:
        json.dump(record, file)


def complete(*names):
    """Fails unless every named resource went through every step."""
    record = records()
    for name in names:
        done = record.get(name, {}).get('done', [])
        if done != list(STEPS):
            sys.exit(f'arm: {name} did not complete the lifecycle, steps done: {", ".join(done) or "none"}')
    print(f'arm: completed the lifecycle: {", ".join(names)}')


def main(command, *args):
    if command == 'step':
        step(*args)
    elif command == 'complete':
        complete(*args)
    elif command == 'lock':
        call('PUT', lock(args[0]), (200, 201), {'properties': {'level': 'CanNotDelete'}})
    elif command == 'unlock':
        call('DELETE', lock(args[0]), (200, 204, 404))
    elif command == 'purge':
        purge(*args)
    else:
        sys.exit(f'arm: unknown command {command}')


main(*sys.argv[1:])
