"""Reads, locks and cleans up through the management API, independently of the client under test."""
import json
import os
import sys
import time
import urllib.request
from urllib.error import HTTPError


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


def main(command, *args):
    if command == 'absent':
        call('GET', f'{args[0]}?api-version={args[1]}', (404,))
    elif command == 'tag':
        resource, version, expected = args
        stored = call('GET', f'{resource}?api-version={version}')[0]
        found = stored.get('tags', {}).get('stage')
        if found != expected:
            sys.exit(f'arm: {resource} has stage {found}, expected {expected}')
        print(json.dumps(stored, sort_keys=True))
    elif command == 'lock':
        call('PUT', lock(args[0]), (200, 201), {'properties': {'level': 'CanNotDelete'}})
    elif command == 'unlock':
        call('DELETE', lock(args[0]), (200, 204, 404))
    elif command == 'purge':
        purge(*args)
    else:
        sys.exit(f'arm: unknown command {command}')


main(*sys.argv[1:])
