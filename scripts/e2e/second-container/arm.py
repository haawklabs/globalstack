"""Reads, locks and cleans up through the management API, independently of the client under test."""
import json
import os
import re
import sys
import tempfile
import time
import urllib.parse
import urllib.request
from pathlib import Path
from urllib.error import HTTPError

# What each lifecycle step must report as changed, and what must be stored afterwards. Every client's lifecycle follows this table.
STEPS = {
    'start': (False, 'gone'),
    'create': (True, 'initial'),
    'repeat': (False, 'same'),
    'update': (True, 'updated'),
    'read': (False, 'same'),
    'listed': (False, 'same'),
    'refused': (False, 'same'),  # A delete under a lock, which also has to fail because of that lock.
    'delete': (True, 'gone'),
    'list': (False, 'gone'),
}


def fetch(url, method='GET', body=None):
    """The status, the parsed body and the headers of one request."""
    if url.startswith('/'):
        url = os.environ['GLOBALSTACK_ENDPOINT'] + url
    # Servers answer with addresses of their own, for a next page or an operation. Only these two are followed.
    elif not url.startswith((os.environ['GLOBALSTACK_ENDPOINT'] + '/', 'https://management.azure.com/')):
        sys.exit(f'arm: refusing to send a request to {url}')
    # The local identity is public, and this bearer is only used for the test's own setup and reads.
    request = urllib.request.Request(url, method=method, data=None if body is None else json.dumps(body).encode(),
                                     headers={'authorization': 'Bearer globalstack-local-token', 'content-type': 'application/json'})
    try:
        response = urllib.request.urlopen(request, timeout=30)
    except HTTPError as error:
        response = error
    with response:
        text = response.read()
        return response.status, json.loads(text) if text else None, response.headers


def call(method, url, expect=(200,), body=None):
    status, parsed, headers = fetch(url, method, body)
    if status not in expect:
        sys.exit(f'arm: {method} {url} answered {status}, expected {" or ".join(map(str, expect))}')
    return parsed, headers


def lock(resource):
    return f'{resource}/providers/Microsoft.Authorization/locks/keep?api-version=2020-05-01'


def purge(location, name):
    """Frees the name of a soft-deleted vault."""
    deleted = f'/subscriptions/{os.environ["AZURE_SUBSCRIPTION_ID"]}/providers/Microsoft.KeyVault/locations/{location}/deletedVaults/{name}'
    call('GET', f'{deleted}?api-version=2023-07-01')
    _, headers = call('POST', f'{deleted}/purge?api-version=2023-07-01', (202,))
    operation = headers['location']
    for _ in range(60):
        status = call('GET', operation)[0]['status']
        if status in ('Succeeded', 'Failed', 'Canceled'):
            break
        time.sleep(1)
    if status != 'Succeeded':
        sys.exit(f'arm: the purge ended as {status}')
    call('GET', f'{deleted}?api-version=2023-07-01', (404,))


def record(label):
    """The file that holds the finished steps of one resource and what was last stored."""
    return Path(tempfile.gettempdir(), f'lifecycle-{label}.json')


def read(label):
    return json.loads(record(label).read_text()) if record(label).exists() else {'done': [], 'stored': None}


def missing(expected, found, path=''):
    """Where the found value differs from the expected properties. An object may hold more, a list may not."""
    if isinstance(expected, dict) and isinstance(found, dict):
        return [line for key, value in expected.items() for line in missing(value, found.get(key), f'{path}.{key}' if path else key)]
    return [] if expected == found else [f'{path} is {json.dumps(found)}, expected {json.dumps(expected)}']


def stored_as(url, what):
    """The stored resource, once it is provisioned. Anything but a provisioningState of Succeeded at the end fails."""
    for _ in range(60):
        status, body, _ = fetch(url)
        if status != 200:
            sys.exit(f'arm: {what} the resource answered {status}, not 200')
        state = (body.get('properties') or {}).get('provisioningState')
        if state == 'Succeeded':
            return body
        if not isinstance(state, str) or state in ('', 'Failed', 'Canceled'):
            sys.exit(f'arm: {what} {url} ended provisioning as {state}')
        time.sleep(1)
    sys.exit(f'arm: {what} {url} is still being provisioned')


def deletions(resource):
    """The answers the server gave to every DELETE of this resource, from its activity log: (status, error code)."""
    since = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(time.time() - 3600))
    query = urllib.parse.urlencode({'api-version': '2015-04-01', '$filter': f"eventTimestamp ge '{since}' and resourceUri eq '{resource}'"})
    url, answers = f'/subscriptions/{resource.split("/")[2]}/providers/Microsoft.Insights/eventtypes/management/values?{query}', []
    while url:
        page = call('GET', url)[0]
        for event in page['value']:
            if event['resourceId'].lower() == resource.lower() and event['httpRequest']['method'] == 'DELETE' and event['eventName']['value'] == 'EndRequest':
                message = event['properties'].get('statusMessage')
                answers.append((event['properties']['statusCode'], json.loads(message)['error']['code'] if message else None))
        url = page.get('nextLink')
    return answers


def not_refused(resource, message):
    """Why this was not the lock refusing the delete of this resource, or None."""
    found = re.search(r"\(ScopeLocked\) The scope '([^']+)' cannot perform delete operation because following scope\(s\) are locked: '([^']+)'\. ", message)
    if not found or {found[1].lower(), found[2].lower()} != {resource.lower()}:
        return 'the report does not say that the lock on this resource refused its delete'
    answers = deletions(resource)
    if not answers or set(answers) != {('Conflict', 'ScopeLocked')}:
        return f'the server answered the delete with {answers}, not 409 Conflict and ScopeLocked'
    return None


def step(name, resource, version, properties):
    """Checks one step: the client's report, as JSON on stdin, and the complete stored resource. The resource as
    created also has to hold the properties, given as JSON in the shape of the management API."""
    changed, after = STEPS[name]
    label = resource.rsplit('/', 1)[1]
    entry = read(label)
    if entry['done'] != list(STEPS)[:list(STEPS).index(name)]:
        sys.exit(f'arm: {label}: the {name} step came after: {", ".join(entry["done"]) or "nothing"}')
    report = json.load(sys.stdin)
    skipped, failed, message = bool(report.get('skipped')), bool(report.get('failed')), str(report.get('msg', ''))
    refused = name == 'refused'
    if report.get('unreachable') or (skipped, failed) != (False, refused) or report.get('changed') is not changed:
        sys.exit(f'arm: {label}: the {name} step reported skipped={skipped}, changed={report.get("changed")}, failed={failed} {message[:300]}')
    if refused and (why := not_refused(resource, message)):
        sys.exit(f'arm: {label}: the {name} step: {why}. It reported: {message[:300]}')
    url, stored, what = f'{resource}?api-version={version}', None, f'{label}: after the {name} step'
    if after == 'gone':
        status = fetch(url)[0]
        if status != 404:
            sys.exit(f'arm: {what} the resource answered {status}, not 404')
    else:
        stored = stored_as(url, what)
        expected = entry['stored'] if after != 'initial' else {**stored, 'tags': {'stage': 'initial'}}
        if after == 'updated':
            expected = {**expected, 'tags': {**expected['tags'], 'stage': 'updated'}}
        differs = []
        if after == 'initial':
            wanted = json.loads(properties)
            if not wanted:
                sys.exit(f'arm: {label}: no properties were given to check the new resource against')
            differs = missing(wanted, stored)
        differs += [f'{key} is {json.dumps(stored.get(key))}, expected {json.dumps(expected.get(key))}'
                    for key in sorted({*stored, *expected}) if stored.get(key, ...) != expected.get(key, ...)]
        if differs:
            sys.exit(f'arm: {what} {"; ".join(differs)[:600]}')
    entry['done'].append(name)
    entry['stored'] = stored
    record(label).write_text(json.dumps(entry))


def complete(*names):
    """Fails unless every named resource went through every step."""
    if not names:
        sys.exit('arm: no resources were named')
    for name in names:
        done = read(name)['done']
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
        call('DELETE', lock(args[0]))
    elif command == 'purge':
        purge(*args)
    else:
        sys.exit(f'arm: unknown command {command}')


if __name__ == '__main__':
    main(*sys.argv[1:])
