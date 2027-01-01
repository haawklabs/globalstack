"""Reads, locks and cleans up through the management API, independently of the client under test, and proves from the
server's record of requests that each lifecycle step was the client's own."""
import hashlib
import json
import os
import re
import signal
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
    """The status, the parsed body and the headers of one request."""
    if url.startswith('/'):
        url = os.environ['GLOBALSTACK_ENDPOINT'] + url
    # Servers answer with addresses of their own, for a next page or an operation. Only these two are followed.
    elif not url.startswith((os.environ['GLOBALSTACK_ENDPOINT'] + '/', 'https://management.azure.com/')):
        sys.exit('arm: refusing to send a request outside the management API')
    # The local identity is public, and this bearer is only used for the test's own setup and reads.
    request = urllib.request.Request(url, method=method, data=None if body is None else json.dumps(body).encode(),
                                     headers={'authorization': 'Bearer globalstack-local-token', 'content-type': 'application/json'})
    try:
        response = opener.open(request, timeout=30)
    except HTTPError as error:
        response = error
    with response:
        if 300 <= response.status < 400:
            sys.exit(f'arm: {method} was redirected')
        text = response.read(2 * 1024 * 1024 + 1)
        if len(text) > 2 * 1024 * 1024:
            sys.exit('arm: response exceeded its byte limit')
        return response.status, json.loads(text) if text else None, response.headers


def call(method, url, expect=(200,), body=None):
    status, parsed, headers = fetch(url, method, body)
    if status not in expect:
        sys.exit(f'arm: {method} answered {status}, expected {" or ".join(map(str, expect))}')
    return parsed, headers


def mark(edge, step, resource, reuse=False):
    """Puts into the server's record where the requests of this script begin or end. What is between the end of one such
    pair and the beginning of the next is the client's own."""
    fields = {'mark': edge, 'step': step, 'of': resource}
    if reuse:
        fields['reuse'] = 'read'
    call('GET', '/_globalstack/health?' + urllib.parse.urlencode(fields))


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


def record(resource):
    """The file that holds the finished steps of one resource and what was last stored."""
    return Path(tempfile.gettempdir(), f'lifecycle-{hashlib.sha256(resource.lower().encode()).hexdigest()}.json')


def read(label):
    return json.loads(record(label).read_text()) if record(label).exists() else {'done': [], 'stored': None}


def missing(expected, found, path=''):
    """Where the found value differs from the expected properties. An object may hold more, a list may not."""
    if isinstance(expected, dict) and isinstance(found, dict):
        return [line for key, value in expected.items() for line in missing(value, found.get(key), f'{path}.{key}' if path else key)]
    return [] if expected == found else [path]


def stored_as(url, what):
    """The stored resource, once it is provisioned. Anything but a provisioningState of Succeeded at the end fails."""
    for _ in range(60):
        status, body, _ = fetch(url)
        if status != 200:
            sys.exit(f'arm: {what} the resource answered {status}, not 200')
        if str(body.get('id')).lower() != url.split('?')[0].lower():
            sys.exit(f'arm: {what} the answer is about a different resource')
        state = (body.get('properties') or {}).get('provisioningState')
        if state == 'Succeeded':
            return body
        if not isinstance(state, str) or state in ('', 'Failed', 'Canceled'):
            sys.exit(f'arm: {what} {url} ended provisioning as {state if state in (None, "", "Failed", "Canceled") else "Invalid"}')
        time.sleep(1)
    sys.exit(f'arm: {what} {url} is still being provisioned')


def deletions(resource):
    """The answers the server gave to every DELETE of this resource, from its activity log: (status, error code)."""
    since = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(time.time() - 3600))
    query = urllib.parse.urlencode({'api-version': '2015-04-01', '$filter': f"eventTimestamp ge '{since}' and resourceUri eq '{resource}'"})
    url, answers = f'/subscriptions/{resource.split("/")[2]}/providers/Microsoft.Insights/eventtypes/management/values?{query}', []
    seen = set()
    while url:
        if not isinstance(url, str) or len(url) > 4096 or url in seen or len(seen) >= 16:
            sys.exit('arm: activity pagination did not finish within its bounds')
        seen.add(url)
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
        return 'the server answered the delete with an unexpected status or error code'
    return None


def step(name, resource, version, properties, refusal='', reuse='False'):
    """Checks one step: the client's report, as JSON on stdin, and the complete stored resource. The resource as
    created also has to hold the properties, given as JSON in the shape of the management API. A refused delete has to
    report the refusal, which the client puts after the text given as refusal."""
    reuse = reuse.lower() == 'true'
    mark('begin', name, resource, reuse)
    changed, after = STEPS[name]
    label = resource.rsplit('/', 1)[1]
    entry = read(resource)
    if entry['done'] != list(STEPS)[:list(STEPS).index(name)]:
        sys.exit(f'arm: {label}: the {name} step came after: {", ".join(entry["done"]) or "nothing"}')
    report = json.loads(sys.stdin.read(2 * 1024 * 1024 + 1))
    skipped, failed, message = bool(report.get('skipped')), bool(report.get('failed')), str(report.get('msg', ''))
    refused = name == 'refused'
    if report.get('unreachable') or (skipped, failed) != (False, refused) or report.get('changed') is not changed:
        value = report.get('changed')
        changed_reported = value if isinstance(value, bool) else 'Invalid'
        diagnostic = ' TLS_CERTIFICATE' if failed and '[SSL: CERTIFICATE_VERIFY_FAILED]' in message else ''
        sys.exit(f'arm: {label}: the {name} step reported skipped={skipped}, changed={changed_reported}, failed={failed}{diagnostic}')
    if refused and (why := not_refused(resource, message, refusal)):
        sys.exit(f'arm: {label}: the {name} step: {why}')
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
        differs += [key if key in {'tags', 'id', 'location', 'sku', 'kind', 'properties', 'name', 'type', 'etag'} else 'other'
                    for key in sorted({*stored, *expected}) if stored.get(key, ...) != expected.get(key, ...)]
        if differs:
            sys.exit(f'arm: {what} differing properties: {", ".join(sorted(set(differs)))}')
    entry['done'].append(name)
    entry['stored'] = stored
    record(resource).write_text(json.dumps(entry))
    mark('end', name, resource, reuse)


def scenario(file):
    group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourcegroups/rg-gs-ansible'
    types = {'microsoft.storage/storageaccounts', 'microsoft.keyvault/vaults', 'microsoft.network/virtualnetworks'}
    try:
        values = json.loads(Path(file).read_text())['proven']['ansible']
        if isinstance(values, list) and len(values) == 4 and all(isinstance(item, str) for item in values):
            ids = [item.lower() for item in values]
            pattern = re.escape(group) + r'/providers/([^/]+/[^/]+)/[a-z0-9][a-z0-9-]*'
            found = [re.fullmatch(pattern, item) for item in ids if item != group]
            if group in ids and len(found) == 3 and all(found) and {item[1] for item in found} == types:
                return ids
    except (OSError, ValueError, TypeError, KeyError):
        pass
    sys.exit('arm: invalid scenario')


def read_only(method, path, resources):
    if method in ('GET', 'HEAD'):
        return True
    if method != 'POST':
        return False
    if re.fullmatch(r'(?:identity:|arm:)?/(?:[a-z0-9.-]+/)?oauth2(?:/v2\.0)?/token', path):
        return True
    if path.endswith('/providers/microsoft.storage/checknameavailability'):
        return any(path.split('/providers/')[0] == resource.split('/resourcegroups/')[0] for resource in resources)
    return path.endswith('/listkeys') and path[:-9] in resources and '/microsoft.storage/storageaccounts/' in path


def unproven(step, own, window, observation, resources):
    collections = {own.rsplit('/', 1)[0]}
    service = '/providers/' in own
    if service:
        scope, provider = own.split('/providers/', 1)
        collections.add(f'{scope.split("/resourcegroups/")[0]}/providers/{provider.rsplit("/", 1)[0]}')
    sent = {'create': ('PUT', 'PATCH'), 'update': ('PUT', 'PATCH'), 'delete': ('DELETE',), 'refused': ('DELETE',)}
    proof = None
    for method, path, query, answer in window:
        status = answer['status']
        target = path == own and method in sent.get(step, ())
        effects = answer['effects']
        if effects and step == 'refused':
            return 'change during the refused delete', None
        if effects and not (target and step in ('create', 'update', 'delete')):
            return f'change something: {method}', None
        if not target and not read_only(method, path, resources):
            return f'change something: {method}', None
        if target and step == 'refused' and status != 409:
            return 'the delete was not 409', None
        if target and step in ('create', 'update', 'delete'):
            kind = 'removed' if step == 'delete' else 'written'
            if any(field != kind or resource != own or seq >= observation for seq, field, resource in effects):
                return 'unexpected or late resource effect', None
            if effects:
                if not 200 <= status < 300:
                    return 'a failed request changed the resource', None
                proof = answer
        elif target and step == 'refused' and status == 409:
            proof = answer
        elif step not in sent and method == 'GET':
            collection_step = step in ('start', 'listed', 'list')
            named = (not (service and collection_step) and path == own and query <= {'api-version'}
                     and status in ((200, 404) if step in ('start', 'list') else (200,)))
            listed = step in ('start', 'listed', 'list') and path in collections and query <= {'api-version'} and status == 200
            if named or listed:
                proof = answer
    if proof:
        return None, {'status': proof['status'], 'sequence': proof['seq']}
    return {'create': 'no write', 'update': 'no write', 'delete': 'no delete', 'refused': 'the delete was not 409'}.get(step, 'the client read nothing of this resource'), None


def check_helper(step, own, window):
    target = lock(own).split('?')[0].lower()
    if step in ('lock', 'unlock'):
        method, status, effect = ('PUT', 201, 'written') if step == 'lock' else ('DELETE', 200, 'removed')
        return len(window) == 1 and any(
            verb == method and path == target and query == {'api-version'} and answer['status'] == status
            and [(kind, resource) for _, kind, resource in answer['effects']] == [(effect, target)]
            for verb, path, query, answer in window)
    if '/providers/microsoft.keyvault/vaults/' not in own or len(window) < 4:
        return False
    subscription = own.split('/resourcegroups/')[0]
    deleted = f'{subscription}/providers/microsoft.keyvault/locations/eastus/deletedvaults/{own.rsplit("/", 1)[1]}'
    poll = re.escape(deleted.rsplit('/deletedvaults/', 1)[0]) + r'/operationresults/[0-9a-f-]+'
    return (all(not answer['effects'] and query == {'api-version'} for _, _, query, answer in window)
            and [(verb, path, answer['status']) for verb, path, _, answer in (*window[:2], window[-1])]
            == [('GET', deleted, 200), ('POST', deleted + '/purge', 202), ('GET', deleted, 404)]
            and all(verb == 'GET' and re.fullmatch(poll, path) and answer['status'] == 200
                    for verb, path, _, answer in window[2:-1]))


def requests(log):
    """The requests of a sealed record, oldest first, as (method, path, query names, answer). The whole record is
    refused, for every step alike, when any part of it is in doubt."""
    def refuse(why):
        sys.exit(f'arm: the record of requests {why}')

    receipt, entries = log['receipt'], log['entries']
    if (receipt['drained'] is not True or receipt['cut'] or receipt['refused'] or receipt.get('unfinished')
            or receipt.get('unrecordedWrites') or log['refused']):
        refuse('is incomplete: something was cut off, turned away or not recorded')
    # The shared activity reader verifies page continuity, genesis and entry hashes before handing over the log.
    for seq, entry in enumerate(entries, 1):
        if entry['seq'] != seq:
            refuse(f'has a sequence gap at entry {seq}')
    seal = entries[-1] if entries else {}
    if (log['chainId'] != receipt['chainId'] or len(entries) != receipt['count'] or seal.get('hash') != receipt['head']
            or seal.get('phase') != 'seal' or seal.get('stateHash') != receipt['stateHash']
            or seal.get('resources') != receipt.get('resources')):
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
            answers[entry['arrival']] = {**entry, 'effects': []}
        elif (entry['phase'] == 'marker' and entry.get('operation') == 'GlobalStack/grader/lateWrite'
              and entry.get('arrival') in answers and all(isinstance(entry.get(kind), list) for kind in ('written', 'removed'))):
            pass
        else:
            refuse(f'has an entry at {entry["seq"]} that is not an answered request or a write of one')
        if entry['phase'] != 'arrival':
            answer = answers[entry['arrival']]
            for kind in ('written', 'removed'):
                for item in entry.get(kind, []):
                    if not isinstance(item, str):
                        refuse('has an invalid resource effect')
                    answer['effects'].append((entry['seq'], kind, item.lower()))
    if len(answers) != len(arrivals):
        refuse('has a request without an answer')
    for seq, arrival in arrivals.items():
        url = urllib.parse.urlsplit(arrival['path'])
        path = url.path.rstrip('/').lower()
        answers[seq]['arrival'] = seq
        if arrival['listener'] != 'arm':  # Only the management API shows what a lifecycle did.
            path = f'{arrival["listener"]}:{path}'
        yield arrival['method'], path, dict(urllib.parse.parse_qsl(url.query, keep_blank_values=True)), answers[seq]


def proven(file, *ids):
    if not ids:
        sys.exit('arm: no resources were named')
    if file == '-':
        raw = sys.stdin.buffer.read(32 * 1024 * 1024 + 1)
    else:
        with Path(file).open('rb') as stream:
            raw = stream.read(32 * 1024 * 1024 + 1)
    if len(raw) > 32 * 1024 * 1024:
        sys.exit('arm: evidence exceeded its byte limit')
    log = json.loads(raw)
    resources = {resource.lower() for resource in ids}
    done = {resource: {} for resource in resources}
    locked = set()
    unlocked = set()
    purged = set()
    window, helper, marked = [], [], None
    for method, path, query, answer in requests(log):
        if path != '/_globalstack/health' or 'mark' not in query:
            (window if marked is None else helper).append((method, path, set(query), answer))
            continue
        step, own = query.get('step'), query.get('of', '').lower()
        if (own not in resources or step not in (*STEPS, 'lock', 'unlock', 'purge')
                or method != 'GET' or answer['status'] != 200 or answer['effects']):
            sys.exit('arm: invalid lifecycle mark')
        label = own.rsplit('/', 1)[1]
        reuse = query.get('reuse')
        if reuse is not None and (reuse != 'read' or step != 'listed' or '/providers/' in own):
            sys.exit('arm: invalid reused read mark')
        if query['mark'] == 'begin' and marked is None:
            marked = (step, own, answer['arrival'], reuse)
        elif query['mark'] == 'end' and marked and marked[:2] == (step, own) and marked[3] == reuse:
            end = answer['arrival']
            if any(a['seq'] >= end or any(seq >= end for seq, _, _ in a['effects']) for _, _, _, a in helper):
                sys.exit('arm: an operation finished after its helper window')
            if step in STEPS:
                gone = step in ('start', 'delete', 'list')
                reads = [a['arrival'] for verb, target, names, a in helper
                         if verb == 'GET' and target == own and names == {'api-version'}
                         and a['status'] == (404 if gone else 200)]
                activity = own.split('/resourcegroups/')[0] + '/providers/microsoft.insights/eventtypes/management/values'
                if (not reads or (gone and len(reads) != 1) or any(verb != 'GET' or a['effects'] or not (
                        target == own and names == {'api-version'} and a['status'] == (404 if gone else 200)
                        or step == 'refused' and target == activity and a['status'] == 200)
                        for verb, target, names, a in helper)):
                    sys.exit(f'arm: {label}: invalid independent observation for {step}')
                if list(done[own]) != list(STEPS)[:list(STEPS).index(step)]:
                    sys.exit(f'arm: {label}: invalid lifecycle order')
                if (step == 'refused' and own not in locked) or (step == 'delete' and own not in unlocked):
                    sys.exit(f'arm: {label}: missing lock operation')
                if any(a['seq'] >= marked[2] for _, _, _, a in window):
                    sys.exit(f'arm: {label}: a client request completed inside the check')
                if reuse:
                    if any(a['effects'] or not read_only(verb, target, resources) for verb, target, _, a in window):
                        sys.exit(f'arm: {label}: changing activity before the reused read')
                    why, proof = None, done[own]['read']
                else:
                    why, proof = unproven(step, own, window, reads[-1], resources)
                if why:
                    sys.exit(f'arm: {label}: the {step} step: {why}')
                done[own][step] = proof
                window = []
            else:
                expected = {'lock': 'listed', 'unlock': 'refused', 'purge': 'list'}[step]
                completed = {'lock': locked, 'unlock': unlocked, 'purge': purged}[step]
                if (own in completed or next(reversed(done[own]), None) != expected
                        or not check_helper(step, own, helper)):
                    sys.exit(f'arm: {label}: invalid {step} operation')
                if any(a['effects'] or a['seq'] >= marked[2] or not read_only(verb, path, resources)
                       for verb, path, _, a in window):
                    sys.exit(f'arm: {label}: client activity before {step} was not judged')
                window = []
                completed.add(own)
            marked, helper = None, []
        else:
            sys.exit(f'arm: {label}: the marks of the {step} step do not pair')
    if marked:
        sys.exit('arm: the record ends inside a marked operation')
    if any(a['effects'] or not read_only(verb, path, resources) for verb, path, _, a in window):
        sys.exit('arm: the record shows a change after the last step')
    for resource, steps in done.items():
        if list(steps) != list(STEPS):
            sys.exit(f'arm: {resource.rsplit("/", 1)[1]} did not complete the lifecycle, steps done: {", ".join(steps) or "none"}')
        if '/providers/microsoft.keyvault/vaults/' in resource and resource not in purged:
            sys.exit('arm: missing vault purge')
    if (log.get('inventory') != {'count': 0, 'value': [], 'nextAfter': None}
            or log['receipt'].get('resources') != 0
            or log['receipt']['stateHash'] != hashlib.sha256(b'[]').hexdigest()):
        sys.exit('arm: the sealed resource inventory is not verified empty')
    return {'resources': sorted(resources), 'steps': done, 'sealHead': log['receipt']['head'], 'finalState': 'empty'}


def main(command, *args):
    if command in ('step', 'lock', 'unlock', 'purge'):
        signal.signal(signal.SIGALRM, lambda *_: sys.exit(124))
        signal.alarm(90)
    if command == 'scenario':
        print(' '.join(scenario(*args)))
    elif command == 'step':
        step(*args)
    elif command == 'proven':
        print(json.dumps(proven(*args)))
    elif command in ('lock', 'unlock', 'purge'):
        mark('begin', command, args[-1])
        if command == 'lock':
            call('PUT', lock(args[0]), (200, 201), {'properties': {'level': 'CanNotDelete'}})
        elif command == 'unlock':
            call('DELETE', lock(args[0]))
        else:
            purge(args[0], args[1].rsplit('/', 1)[1])
        mark('end', command, args[-1])
    else:
        sys.exit(f'arm: unknown command {command}')


if __name__ == '__main__':
    try:
        main(*sys.argv[1:])
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        sys.exit('arm: invalid input or management response')
