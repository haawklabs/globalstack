"""Reads, locks and cleans up through the management API, independently of the client under test, and proves from the
server's record of requests that each lifecycle step was the client's own."""
import hashlib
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

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


opener = urllib.request.build_opener(NoRedirect)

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
    """The status, raw body and headers of one request."""
    if url.startswith('/'):
        url = os.environ['GLOBALSTACK_ENDPOINT'] + url
    # Servers answer with addresses of their own, for a next page or an operation. Only these two are followed.
    elif not url.startswith((os.environ['GLOBALSTACK_ENDPOINT'] + '/', 'https://management.azure.com/')):
        sys.exit(f'arm: refusing to send a request to {url}')
    # The local identity is public, and this bearer is only used for the test's own setup and reads.
    request = urllib.request.Request(url, method=method, data=None if body is None else json.dumps(body).encode(),
                                     headers={'authorization': 'Bearer globalstack-local-token', 'content-type': 'application/json'})
    try:
        response = opener.open(request, timeout=30)
    except HTTPError as error:
        response = error
    with response:
        if 300 <= response.status < 400:
            sys.exit(f'arm: {method} {url} was redirected, which is not followed')
        return response.status, response.read(), response.headers


def call(method, url, expect=(200,), body=None):
    status, raw, headers = fetch(url, method, body)
    if status not in expect:
        sys.exit(f'arm: {method} {url} answered {status}, expected {" or ".join(map(str, expect))}\n{raw.decode(errors="replace")}')
    return json.loads(raw) if raw else None, headers


def mark(edge, step, resource):
    """Puts into the server's record where the requests of this script begin or end. What is between the end of one such
    pair and the beginning of the next is the client's own."""
    call('GET', '/_globalstack/health?' + urllib.parse.urlencode({'mark': edge, 'step': step, 'of': resource}))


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
        status, raw, _ = fetch(url)
        if status != 200:
            sys.exit(f'arm: {what} the resource answered {status}, not 200\n{raw.decode(errors="replace")}')
        body = json.loads(raw) if raw else None
        if str(body.get('id')).lower() != url.split('?')[0].lower():
            sys.exit(f'arm: {what} the answer is about {body.get("id")}')
        state = (body.get('properties') or {}).get('provisioningState')
        if state == 'Succeeded':
            return body
        if not isinstance(state, str) or state in ('', 'Failed', 'Canceled'):
            sys.exit(f'arm: {what} {url} ended provisioning as {state}. Response: {json.dumps(body)}')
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


def not_refused(resource, message, lead):
    """Why this was not the lock refusing the delete of this resource, or None. The message has to be the module's whole
    error: the text it puts first, then the server's error as the Azure SDK prints it."""
    found = re.fullmatch(r"\(ScopeLocked\) (The scope '([^']+)' cannot perform delete operation because following scope\(s\) "
                         r"are locked: '([^']+)'\. Please remove the lock and try again\.)\nCode: ScopeLocked\nMessage: \1",
                         message.removeprefix(lead))
    if not lead or not message.startswith(lead) or not found or {found[2].lower(), found[3].lower()} != {resource.lower()}:
        return 'the report does not say that the lock on this resource refused its delete'
    answers = deletions(resource)
    if not answers or set(answers) != {('Conflict', 'ScopeLocked')}:
        return f'the server answered the delete with {answers}, not 409 Conflict and ScopeLocked'
    return None


def step(name, resource, version, properties, refusal=''):
    """Checks one step: the client's report, as JSON on stdin, and the complete stored resource. The resource as
    created also has to hold the properties, given as JSON in the shape of the management API. A refused delete has to
    report the refusal, which the client puts after the text given as refusal."""
    mark('begin', name, resource)
    changed, after = STEPS[name]
    label = resource.rsplit('/', 1)[1]
    entry = read(label)
    if entry['done'] != list(STEPS)[:list(STEPS).index(name)]:
        sys.exit(f'arm: {label}: the {name} step came after: {", ".join(entry["done"]) or "nothing"}')
    report = json.load(sys.stdin)
    skipped, failed, message = bool(report.get('skipped')), bool(report.get('failed')), str(report.get('msg', ''))
    refused = name == 'refused'
    if report.get('unreachable') or (skipped, failed) != (False, refused) or report.get('changed') is not changed:
        sys.exit(f'arm: {label}: the {name} step reported skipped={skipped}, changed={report.get("changed")}, failed={failed} {message}')
    if refused and (why := not_refused(resource, message, refusal)):
        sys.exit(f'arm: {label}: the {name} step: {why}. It reported: {message}')
    url, stored, what = f'{resource}?api-version={version}', None, f'{label}: after the {name} step'
    if after == 'gone':
        status, raw, _ = fetch(url)
        if status != 404:
            sys.exit(f'arm: {what} the resource answered {status}, not 404\n{raw.decode(errors="replace")}')
        if raw:
            json.loads(raw)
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
            sys.exit(f'arm: {what} {"; ".join(differs)}')
    entry['done'].append(name)
    entry['stored'] = stored
    record(label).write_text(json.dumps(entry))
    mark('end', name, resource)


def unproven(step, resource, window):
    """Why the client's requests before this step do not show that it did the step, or None."""
    own = resource.lower()
    collections = {own.rsplit('/', 1)[0]}  # In the group, and in the whole subscription.
    if '/providers/' in own:
        collections.add(f'{own.split("/resourcegroups/")[0]}/providers/{own.split("/providers/")[1].rsplit("/", 1)[0]}')
    # What the server says was changed counts, whatever the method.
    changes = [f'{method} {path}' for method, path, _, answer in window if answer.get('written') or answer.get('removed')]
    sent = [f'{method} {path}' for method, path, _, _ in window if method in ('PUT', 'PATCH', 'DELETE')]
    deleted = [answer['status'] for method, path, _, answer in window if method == 'DELETE' and path == own]

    def lowered(answer, kind):
        return [one.lower() for one in answer.get(kind, [])]

    if step in ('create', 'update'):
        accepted = any(method in ('PUT', 'PATCH') and 200 <= answer['status'] < 300 and own in lowered(answer, 'written')
                       for method, _, _, answer in window)
        return None if accepted else 'no write of the client to this resource was accepted'
    if step == 'delete':
        accepted = any(method == 'DELETE' and path == own and 200 <= answer['status'] < 300 and own in lowered(answer, 'removed')
                       for method, path, _, answer in window)
        return None if accepted else f'no delete of this resource by the client was accepted and removed it: {deleted}'
    if step == 'refused':
        if changes:
            return f'the record shows a change during the refused delete: {changes[0]}'
        return None if deleted and set(deleted) == {409} else f'the client\'s delete of this resource was answered {deleted}, not 409'
    if changes or sent:
        return f'the client changed or tried to change something: {(changes or sent)[0]}'
    # Only the resource itself can be missing. A list step may also take the plain collection, which no filter narrows.
    gone = (200, 404) if step in ('start', 'list') else (200,)
    read_it = any(method == 'GET' and (path == own and answer['status'] in gone or step in ('start', 'listed', 'list')
                                       and path in collections and query <= {'api-version'} and answer['status'] == 200)
                  for method, path, query, answer in window)
    return None if read_it else 'the client read nothing of this resource'


def requests(log):
    """The requests of a sealed record, oldest first, as (method, path, query names, answer). The whole record is
    refused, for every step alike, when any part of it is in doubt."""
    def refuse(why):
        sys.exit(f'arm: the record of requests {why}')

    receipt, entries = log['receipt'], log['entries']
    if (receipt['drained'] is not True or receipt['cut'] or receipt['refused'] or receipt.get('unfinished')
            or receipt.get('unrecordedWrites') or log['refused']):
        refuse('is incomplete: something was cut off, turned away or not recorded')
    head = receipt['genesis']
    for seq, entry in enumerate(entries, 1):
        text = json.dumps({key: value for key, value in entry.items() if key != 'hash'}, separators=(',', ':'), ensure_ascii=False)
        head = hashlib.sha256((head + text).encode()).hexdigest()
        if entry['seq'] != seq or entry['hash'] != head:
            refuse(f'does not follow its chain at entry {seq}')
    seal = entries[-1] if entries else {}
    if (log['chainId'] != receipt['chainId'] or len(entries) != receipt['count'] or head != receipt['head']
            or seal.get('phase') != 'seal' or seal.get('stateHash') != receipt['stateHash']):
        refuse('is not the one the seal received')
    arrivals, answers = {}, {}
    for entry in entries[:-1]:
        if any(entry.get(field) for field in ('truncated', 'truncatedFields', 'handlerFailed', 'unfinished')):
            refuse(f'has a cut, failed or unfinished request at entry {entry["seq"]}')
        if entry['phase'] == 'arrival':
            arrivals[entry['seq']] = entry
        elif (entry['phase'] == 'completion' and entry['status'] and entry['arrival'] not in answers
              and arrivals.get(entry['arrival'], {}).get('listener') == entry['listener']
              # The management API always says what a request wrote and removed, if only nothing.
              and (entry['listener'] != 'arm' or all(isinstance(entry.get(kind), list) for kind in ('written', 'removed')))):
            answers[entry['arrival']] = dict(entry)
        elif entry.get('operation') == 'GlobalStack/grader/lateWrite' and entry.get('arrival') in answers:
            answer = answers[entry['arrival']]  # A late write belongs to its request.
            for kind in ('written', 'removed'):
                answer[kind] = answer.get(kind, []) + entry.get(kind, [])
        else:
            refuse(f'has an entry at {entry["seq"]} that is not an answered request or a write of one')
    if len(answers) != len(arrivals):
        refuse('has a request without an answer')
    for seq, arrival in arrivals.items():
        url = urllib.parse.urlsplit(arrival['path'])
        path = url.path.rstrip('/').lower()
        if arrival['listener'] != 'arm':  # Only the management API shows what a lifecycle did.
            path = f'{arrival["listener"]}:{path}'
        yield arrival['method'], path, dict(urllib.parse.parse_qsl(url.query, keep_blank_values=True)), answers[seq]


def proven(file, *names):
    """Fails unless every named resource went through every step, each with requests of the client itself, as the
    server recorded them. The file holds the sealed activity log of the grader interface and the receipt of the seal."""
    if not names:
        sys.exit('arm: no resources were named')
    done, window, marked = {}, [], None  # marked: what arm.py is doing, between its two marks.
    for method, path, query, answer in list(requests(json.loads(Path(file).read_text()))):
        if path != '/_globalstack/health' or 'mark' not in query:
            if not marked:
                window.append((method, path, set(query), answer))
            continue
        step, resource = query['step'], query['of']
        label = resource.rsplit('/', 1)[-1]  # A purge is marked with a bare name.
        if query['mark'] == 'begin' and not marked:
            marked = step, resource
            # Only a step is judged. What came before a lock, an unlock or a purge stays for the next step.
            if step in STEPS:
                if why := unproven(step, resource, window):
                    sys.exit(f'arm: {label}: the {step} step: {why}')
                window = []
        elif query['mark'] == 'end' and marked == (step, resource):
            marked = None
            if step in STEPS:
                done.setdefault(label, []).append(step)
        else:
            sys.exit(f'arm: {label}: the marks of the {step} step do not pair')
    if marked:
        sys.exit(f'arm: the record ends inside the {marked[0]} step')
    if any(answer.get('written') or answer.get('removed') for _, _, _, answer in window):
        sys.exit('arm: the record shows a change after the last step')
    for name in names:
        if done.get(name) != list(STEPS):
            sys.exit(f'arm: {name} did not complete the lifecycle, steps done: {", ".join(done.get(name, [])) or "none"}')
    print(f'arm: completed the lifecycle, each step by the client\'s own requests: {", ".join(names)}')


def main(command, *args):
    if command == 'step':
        step(*args)
    elif command == 'proven':
        proven(*args)
    elif command in ('lock', 'unlock', 'purge'):
        mark('begin', command, args[-1])
        if command == 'lock':
            call('PUT', lock(args[0]), (200, 201), {'properties': {'level': 'CanNotDelete'}})
        elif command == 'unlock':
            call('DELETE', lock(args[0]))
        else:
            purge(*args)
        mark('end', command, args[-1])
    else:
        sys.exit(f'arm: unknown command {command}')


if __name__ == '__main__':
    main(*sys.argv[1:])
