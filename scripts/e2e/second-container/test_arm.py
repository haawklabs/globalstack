"""Wrong inputs for the rules of arm.py and for the verdict of negatives.sh. No containers: python3 test_arm.py"""
import hashlib
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError
from unittest import mock

import arm

GROUP = '/subscriptions/s/resourceGroups/g'
ANSIBLE_RESOURCES = ['rg-gs-ansible', 'gsansstore01', 'gs-ans-vault01', 'gs-ans-vnet01']
LOCKED = (f"The scope '{GROUP}' cannot perform delete operation because following scope(s) are locked: '{GROUP}'. "
          'Please remove the lock and try again.')
LEAD = 'Error delete resource group g - '
REFUSAL = f'{LEAD}(ScopeLocked) {LOCKED}\nCode: ScopeLocked\nMessage: {LOCKED}'
SAME, CHANGED, REFUSED = {'changed': False}, {'changed': True}, {'changed': False, 'failed': True, 'msg': REFUSAL}


def stored(stage, **properties):
    return {'id': GROUP, 'location': 'eastus', 'tags': {'stage': stage}, 'properties': {'provisioningState': 'Succeeded', **properties}}


def answered(status='Conflict', code='ScopeLocked'):
    return {'value': [{'resourceId': GROUP, 'httpRequest': {'method': 'DELETE'}, 'eventName': {'value': 'EndRequest'},
                       'properties': {'statusCode': status, 'statusMessage': json.dumps({'error': {'code': code}})}}]}


# A lifecycle that passes: the step, what the client reports and what the server then holds.
GOOD = [('start', SAME, None), ('create', CHANGED, stored('initial')), ('repeat', SAME, stored('initial')),
        ('update', CHANGED, stored('updated')), ('read', SAME, stored('updated')), ('listed', SAME, stored('updated')),
        ('refused', REFUSED, stored('updated')), ('delete', CHANGED, None), ('list', SAME, None)]


class Rules(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = mock.patch('tempfile.gettempdir', return_value=folder.name)
        self.folder.start()
        self.addCleanup(self.folder.stop)

    def step(self, name, report, resource, log=None, properties='{"location": "eastus"}', lead=LEAD, status=None):
        def fetch(url, method='GET', body=None):
            if url.startswith('/_globalstack/'):
                return 200, b'{}', {}
            if 'eventtypes' in url:
                return 200, json.dumps(log or answered()).encode(), {}
            return (status or 404, b'{}', {}) if resource is None else (status or 200, json.dumps(resource).encode(), {})

        with mock.patch.object(arm, 'fetch', fetch), mock.patch.object(sys, 'stdin', io.StringIO(json.dumps(report))):
            arm.step(name, GROUP, 'v', properties, lead)

    def refuses(self, at, expected, report=None, resource=..., **other):
        """The good lifecycle up to the named step, then that step with one wrong input."""
        for name, good_report, good_resource in GOOD:
            if name == at:
                with self.assertRaises(SystemExit) as failure:
                    self.step(name, good_report if report is None else report, good_resource if resource is ... else resource, **other)
                self.assertIn(expected, str(failure.exception))
                return str(failure.exception)
            self.step(name, good_report, good_resource)

    def test_the_good_lifecycle_passes(self):
        for name, report, resource in GOOD:
            self.step(name, report, resource)

    def test_reports(self):
        for report in ({'changed': True}, {}, {'changed': 0}, {'changed': False, 'skipped': True},
                       {'changed': False, 'failed': True}, {'changed': False, 'unreachable': True}):
            with self.subTest(report=report):
                self.setUp()
                self.refuses('repeat', 'the repeat step reported', report)

    def test_full_module_failure(self):
        message = 'x' * 400 + 'final module detail'
        for name, report in (('repeat', {**SAME, 'failed': True}), ('refused', REFUSED)):
            with self.subTest(name=name):
                self.setUp()
                self.refuses(name, message, {**report, 'msg': message})

    def test_all_stored_differences(self):
        payload = 'x' * 650 + 'end of first mismatch'
        self.refuses('create', f'first is "{payload}", expected "short"; second is 1, expected 2',
                     resource={**stored('initial'), 'first': payload, 'second': 1},
                     properties='{"first": "short", "second": 2}')

    def test_a_missing_resource_response_still_has_to_be_valid(self):
        mark = (200, b'{}', {})
        with mock.patch.object(arm, 'fetch', side_effect=[mark, (404, b'invalid JSON', {}), mark]), \
                mock.patch.object(sys, 'stdin', io.StringIO(json.dumps(SAME))):
            with self.assertRaises(json.JSONDecodeError):
                arm.step('start', GROUP, 'v', '{}')

    def test_information_reports_must_not_claim_change(self):
        for name in ('read', 'listed', 'list'):
            with self.subTest(name=name):
                self.setUp()
                self.refuses(name, f'the {name} step reported skipped=False, changed=True', CHANGED)

    def test_provisioning(self):
        for state in (None, '', 'Failed', 'Canceled'):
            with self.subTest(state=state):
                self.setUp()
                self.refuses('create', f'ended provisioning as {state}', resource=stored('initial', provisioningState=state))
        for properties in ({}, {'properties': None}):
            with self.subTest(properties=properties):
                self.setUp()
                self.refuses('create', 'ended provisioning as None', resource={**stored('initial'), 'properties': None, **properties})

        for code, message in (('QuotaExceeded', 'Account quota reached'), ('SkuUnavailable', 'The requested SKU is unavailable')):
            with self.subTest(code=code):
                self.setUp()
                error = {'code': code, 'message': message}
                diagnostic = self.refuses('create', 'ended provisioning as Failed',
                                          resource=stored('initial', provisioningState='Failed', error=error))
                self.assertIn(code, diagnostic)
                self.assertIn(message, diagnostic)

        self.setUp()
        with mock.patch('time.sleep'):
            self.refuses('create', 'is still being provisioned', resource=stored('initial', provisioningState='Updating'))

    def test_stored_resource(self):
        self.refuses('start', 'answered 200, not 404', resource=stored('initial'))
        self.setUp()
        self.refuses('create', 'answered 404, not 200', resource=None)
        self.setUp()
        self.refuses('create', 'location is "eastus", expected "westus"', properties='{"location": "westus"}')
        self.setUp()
        self.refuses('create', 'properties.subnets is [1], expected []', resource=stored('initial', subnets=[1]),
                     properties='{"properties": {"subnets": []}}')
        self.setUp()
        self.refuses('create', 'no properties were given', properties='{}')
        self.setUp()
        self.refuses('repeat', 'extra is null', resource={**stored('initial'), 'extra': None})
        self.setUp()
        self.refuses('update', 'tags is', resource=stored('initial'))
        self.setUp()
        self.refuses('delete', 'answered 200, not 404', resource=stored('updated'))

    def test_another_resource_and_other_statuses(self):
        self.refuses('create', 'the answer is about', resource={**stored('initial'), 'id': f'{GROUP}x'})
        self.setUp()
        self.refuses('create', 'the answer is about None', resource={k: v for k, v in stored('initial').items() if k != 'id'})
        self.setUp()
        self.refuses('create', 'the resource answered 500, not 200', resource=..., status=500)
        self.setUp()
        self.refuses('start', 'answered 500, not 404', status=500)
        self.setUp()
        self.refuses('create', 'properties.sku is null', properties='{"properties": {"sku": "s"}}')
        self.setUp()
        self.refuses('update', 'tags is', resource={**stored('updated'), 'tags': {}})
        self.setUp()
        self.refuses('refused', 'reported skipped=False, changed=False, failed=False', SAME)  # The lock did not hold.
        for event in ({'resourceId': f'{GROUP}x'}, {'eventName': {'value': 'BeginRequest'}}, {'httpRequest': {'method': 'PUT'}}):
            with self.subTest(event=event):
                self.setUp()
                self.refuses('refused', 'answered the delete with []', log={'value': [{**answered()['value'][0], **event}]})

    def test_purge(self):
        def run(before=200, accepted=202, operation='Succeeded', after=404):
            seen = []

            def fetch(url, method='GET', body=None):
                if method == 'POST':
                    return accepted, b'', {'location': 'https://management.azure.com/operation'}
                if url.endswith('/operation'):
                    return 200, json.dumps({'status': operation}).encode(), {}
                seen.append(url)
                return (before if len(seen) == 1 else after), b'', {}

            with mock.patch.object(arm, 'fetch', fetch), mock.patch('time.sleep'), \
                    mock.patch.dict(os.environ, {'AZURE_SUBSCRIPTION_ID': 's'}):
                arm.purge('eastus', 'gs-vault')

        run()
        for wrong, expected in (({'before': 404}, 'answered 404, expected 200'), ({'accepted': 200}, 'expected 202'),
                                ({'operation': 'Failed'}, 'ended as Failed'), ({'operation': 'InProgress'}, 'ended as InProgress'),
                                ({'after': 200}, 'answered 200, expected 404')):
            with self.subTest(wrong=wrong), self.assertRaisesRegex(SystemExit, expected):
                run(**wrong)

    def test_refusal(self):
        other = REFUSAL.replace("resourceGroups/g'", "resourceGroups/other'")
        for message in ('Expected ScopeLocked but got Timeout', 'ScopeLocked', other, REFUSAL.replace('delete', 'write'),
                        REFUSAL.replace(f"'{GROUP}'. Please", f"'{GROUP}', '{GROUP}/x'. Please"),
                        f'Previous response: {REFUSAL}', f'{REFUSAL}\nFinal failure: Timeout', f'{REFUSAL} Timeout',
                        f'{LEAD}Timeout after {REFUSAL.removeprefix(LEAD)}', REFUSAL.removeprefix(LEAD)):
            with self.subTest(message=message):
                self.setUp()
                self.refuses('refused', 'does not say that the lock', {**REFUSED, 'msg': message})
        self.setUp()
        self.refuses('refused', 'does not say that the lock', lead='')
        for log in ({'value': []}, answered('OK'), answered(code='Timeout'), answered('GatewayTimeout')):
            with self.subTest(log=log):
                self.setUp()
                self.refuses('refused', 'the server answered the delete with', log=log)

    def test_order(self):
        with self.assertRaisesRegex(SystemExit, 'came after: nothing'):
            self.step('create', CHANGED, stored('initial'))


# The client's requests before each step of a resource group that did its work: method, path, status and what was written.
GROUPS = '/subscriptions/s/resourcegroups'
OWN = f'{GROUPS}/g'
READ, WRITE = [('GET', OWN, 200, [])], [('PUT', OWN, 200, [GROUP])]
CLIENT = {'start': [('GET', OWN, 404, [])], 'create': WRITE, 'repeat': READ, 'update': WRITE, 'read': READ,
          'listed': [('GET', GROUPS, 200, [])], 'refused': [('DELETE', OWN, 409, [])], 'delete': [('DELETE', OWN, 202, [], [GROUP])],
          'list': [('GET', GROUPS, 200, [])]}


def sealed(entries, **changes):
    """A log as the grader seals it: the entries chained by their hashes, the seal entry last, and the receipt of it."""
    entries = [*entries, {'phase': 'seal', 'listener': 'grader', 'stateHash': 'state'}]
    head = 'genesis'
    for seq, entry in enumerate(entries, 1):
        entry = entries[seq - 1] = {'seq': seq, **{key: value for key, value in entry.items() if key not in ('seq', 'hash')}}
        head = hashlib.sha256((head + json.dumps(entry, separators=(',', ':'), ensure_ascii=False)).encode()).hexdigest()
        entry['hash'] = head
    receipt = {'chainId': 'c', 'genesis': 'genesis', 'head': head, 'count': len(entries), 'stateHash': 'state',
               'drained': True, 'cut': 0, 'refused': 0}
    return {'chainId': 'c', 'receipt': receipt, 'refused': 0, 'entries': entries, **changes}


def recorded(client):
    """The entries of a run: the marks of every step around the script's own requests, the client's between them."""
    entries = []

    def request(method, path=None, status=None, written=(), removed=(), listener='arm'):
        if method in ('late', 'orphan'):  # A write recorded after its request's answer, or by no recorded request.
            entries.append({'phase': 'marker', 'operation': 'GlobalStack/grader/lateWrite',
                            'arrival': len(entries) - 1 if method == 'late' else None, 'written': [GROUP], 'removed': []})
            return
        entries.append({'phase': 'arrival', 'listener': listener, 'method': method,
                        'path': path if '?' in path else f'{path}?api-version=v'})
        if status is not None:
            entries.append({'phase': 'completion', 'arrival': len(entries), 'listener': listener, 'status': status,
                            'written': list(written), 'removed': list(removed)})

    def mark(edge, step, of):
        request('GET', f'/_globalstack/health?mark={edge}&step={step}&of={of}', 200)

    for edge in ('begin', 'end'):  # The test's cleanup, marked with a bare name.
        mark(edge, 'purge', 'gs-vault')
    for step in arm.STEPS:
        for one in client.get(step, []):
            request(*one)
        mark('begin', step, GROUP)
        request('PUT', OWN, 200, [GROUP])  # The script's own requests prove nothing about the client.
        mark('end', step, GROUP)
    return entries


class Proof(unittest.TestCase):
    def prove(self, log, *names):
        with tempfile.NamedTemporaryFile('w') as file, mock.patch('sys.stdout', io.StringIO()):
            json.dump(log, file)
            file.flush()
            arm.proven(file.name, *(names or ['g']))

    def refuses(self, expected, log, *names):
        with self.assertRaises(SystemExit) as failure:
            self.prove(log, *names)
        self.assertIn(expected, str(failure.exception))

    def run_with(self, **steps):
        return sealed(recorded({**CLIENT, **steps}))

    def test_the_clients_own_requests_prove_the_lifecycle(self):
        self.prove(self.run_with())
        self.prove(self.run_with(start=[('GET', GROUPS, 200, [])], list=[('GET', OWN, 404, [])]))

    def test_a_completed_http_error_can_be_retried(self):
        self.prove(self.run_with(repeat=[('GET', OWN, 500, []), *READ]))

    def test_a_late_write_belongs_to_its_delete(self):
        entries = recorded({**CLIENT, 'delete': [('DELETE', OWN, 202, []), ('late',)]})
        late = next(entry for entry in entries if entry.get('operation'))
        late.update(written=[], removed=[GROUP])
        self.prove(sealed(entries))

    def test_a_step_that_only_reports(self):
        for step in arm.STEPS:
            with self.subTest(step=step):
                self.refuses(f'g: the {step} step:', self.run_with(**{step: []}))

    def test_requests_that_do_not_count(self):
        for step, requests, expected in (
                ('repeat', [('GET', f'{GROUPS}/other', 200, [])], 'read nothing'),
                ('repeat', [('GET', OWN, 404, [])], 'read nothing'),
                ('repeat', [('GET', GROUPS, 200, [])], 'read nothing'),
                ('read', [('GET', GROUPS, 200, [])], 'read nothing'),
                ('read', [('GET', OWN, 500, [])], 'read nothing'),
                ('read', [('GET', OWN, 200, [], [], 'blob')], 'read nothing'),
                ('listed', [('GET', f'{GROUPS}?$filter=x&api-version=v', 200, [])], 'read nothing'),
                ('listed', [('GET', f'{GROUPS}?$top=1&api-version=v', 200, [])], 'read nothing'),
                ('list', [('GET', f'{GROUPS}?$skiptoken=t&api-version=v', 200, [])], 'read nothing'),
                ('listed', [('GET', GROUPS, 404, [])], 'read nothing'),
                ('start', [('GET', GROUPS, 404, [])], 'read nothing'),
                ('list', [('GET', GROUPS, 404, [])], 'read nothing'),
                ('repeat', READ + WRITE, 'change something: PUT'),
                ('repeat', [('GET', OWN, 200, [GROUP])], 'change something: GET'),
                ('read', [('GET', OWN, 200, [], [GROUP])], 'change something: GET'),
                ('read', READ + [('HEAD', OWN, 200, [GROUP])], 'change something: HEAD'),
                ('repeat', READ + [('late',)], 'change something: GET'),
                ('list', READ + [('DELETE', f'{GROUPS}/other', 200, [])], 'change something: DELETE'),
                ('read', READ + [('POST', f'{OWN}/x', 200, [GROUP])], 'change something: POST'),
                ('create', READ, 'no write'),
                ('create', [('PUT', OWN, 400, [])], 'no write'),
                ('update', [('PUT', OWN, 200, [])], 'no write'),
                ('update', [('PUT', f'{GROUPS}/other', 200, [f'{GROUPS}/other'])], 'no write'),
                ('refused', [('DELETE', OWN, 202, [])], 'not 409'),
                ('refused', [('DELETE', OWN, 409, []), ('DELETE', OWN, 202, [])], 'not 409'),
                ('refused', [('DELETE', OWN, 409, [], [GROUP])], 'change during the refused delete'),
                ('refused', [('GET', OWN, 200, [GROUP]), ('DELETE', OWN, 409, [])], 'change during the refused delete'),
                ('refused', [('DELETE', OWN, 409, []), ('late',)], 'change during the refused delete'),
                ('delete', [('DELETE', OWN, 409, [])], 'no delete'),
                ('delete', [('DELETE', OWN, 202, [])], 'no delete'),
                ('delete', [('DELETE', OWN, 202, []), ('POST', f'{OWN}/x', 200, [], [GROUP])], 'no delete')):
            with self.subTest(step=step, requests=requests):
                self.refuses(expected, self.run_with(**{step: requests}))

    def test_a_record_in_doubt_is_refused_whole(self):
        # Each is added to a run that passes, where no step would look at it.
        for name, extra in (('unanswered', [('GET', OWN)]), ('status 0', [('GET', OWN, 0, [])]), ('orphan', [('orphan',)])):
            with self.subTest(name):
                entries = recorded(CLIENT)
                for one in extra:
                    if one[0] == 'orphan':
                        entries.append({'phase': 'marker', 'operation': 'GlobalStack/grader/lateWrite', 'arrival': None, 'written': [GROUP]})
                        continue
                    entries.append({'phase': 'arrival', 'listener': 'arm', 'method': one[0], 'path': one[1]})
                    if len(one) > 2:
                        entries.append({'phase': 'completion', 'arrival': len(entries), 'listener': 'arm', 'status': one[2]})
                self.refuses('record of requests', sealed(entries))
        for field in ('truncated', 'truncatedFields', 'handlerFailed', 'unfinished'):
            with self.subTest(field):
                entries = recorded(CLIENT)
                entries[1][field] = True
                self.refuses('cut, failed or unfinished', sealed(entries))
        for name, change in (('another listener', {'listener': 'blob'}), ('no written list', {'written': None}),
                             ('no removed list', {'removed': None})):
            with self.subTest(name):
                entries = recorded(CLIENT)
                entries[1].update(change)
                self.refuses('not an answered request', sealed(entries))
        marker = {'phase': 'marker', 'operation': 'GlobalStack/grader/handlerFailed', 'arrival': 1}
        self.refuses('not an answered request', sealed(recorded(CLIENT) + [marker]))

    def test_the_seal(self):
        whole = self.run_with()
        receipt, entries = whole['receipt'], whole['entries']
        for change in ({'drained': False}, {'cut': 1}, {'refused': 1}, {'unfinished': 1}, {'unrecordedWrites': 1},
                       {'genesis': 'x'}, {'head': 'x'}, {'count': receipt['count'] + 1}, {'chainId': 'x'}, {'stateHash': 'x'}):
            with self.subTest(change=change):
                self.refuses('record of requests', {**whole, 'receipt': {**receipt, **change}})
        for name, change in (('log full', {'refused': 1}), ('another chain', {'chainId': 'x'}), ('cut short', {'entries': entries[:-1]}),
                             ('one missing', {'entries': entries[1:]}), ('empty', {'entries': []}),
                             ('edited', {'entries': [{**entries[0], 'method': 'PUT'}, *entries[1:]]})):
            with self.subTest(name):
                self.refuses('record of requests', {**whole, **change})

    def test_marks_pair_and_nothing_changes_unjudged(self):
        entries = recorded(CLIENT)
        marks = [i for i, entry in enumerate(entries) if 'mark=' in entry.get('path', '')]

        def without(*at):
            kept = [dict(entry) for i, entry in enumerate(entries) if not any(i in (one, one + 1) for one in at)]
            for i, entry in enumerate(kept):
                if entry['phase'] == 'completion':
                    entry['arrival'] = i  # The sequence number of the entry before it.
            return sealed(kept)

        for name, at in (('a begin', marks[2]), ('an end', marks[3]), ('the last end', marks[-1])):
            with self.subTest(name):
                self.refuses('arm:', without(at))
        # Before the purge of the test's cleanup, which is not judged, and after the last step.
        change = [
            {'phase': 'arrival', 'listener': 'arm', 'method': 'PUT', 'path': OWN},
            {'phase': 'completion', 'arrival': None, 'listener': 'arm', 'status': 200, 'written': [GROUP], 'removed': []}]
        before = [dict(entry) for entry in change + entries]
        after = [dict(entry) for entry in entries + change]
        for i, entry in enumerate(before + after):
            if entry['phase'] == 'completion':
                entry['arrival'] = (i if i < len(before) else i - len(before))
        self.refuses('change something', sealed(before))
        self.refuses('a change after the last step', sealed(after))

    def test_completion(self):
        for name in ANSIBLE_RESOURCES:
            with self.subTest(name=name):
                self.refuses(f'{name} did not complete the lifecycle, steps done: none', self.run_with(), 'g', name)
        self.refuses('steps done: none', sealed(recorded(CLIENT)[:4]))
        with self.assertRaisesRegex(SystemExit, 'no resources were named'):
            arm.proven('unused')


class Launcher(unittest.TestCase):
    def test_ansible_expected_resources(self):
        source = Path(__file__).resolve().parent
        config = json.loads((source / 'clients.lock.json').read_text())
        valid = ' '.join(ANSIBLE_RESOURCES)
        omissions = [' '.join(name for name in ANSIBLE_RESOURCES if name != missing) for missing in ANSIBLE_RESOURCES]
        invalid = [*omissions, f'{valid} {ANSIBLE_RESOURCES[0]}', '', None, ANSIBLE_RESOURCES,
                   f'{valid}\nextra', f'{valid}\x00', valid.replace(ANSIBLE_RESOURCES[0], 'other')]
        with tempfile.TemporaryDirectory() as directory:
            launcher = Path(directory, 'scripts/e2e/client-rehearsal.sh')
            lock = launcher.with_name('second-container') / 'clients.lock.json'
            lock.parent.mkdir(parents=True)
            launcher.write_bytes((source.parent / launcher.name).read_bytes())
            launcher.with_name('second-container-clients.sh').write_text('printf "%s\\n" "$GSC_PROVE"\n')
            env = {**os.environ, 'GSC_CLIENT_KIT': directory, 'GSC_EMULATOR_IMAGE': 'test'}
            for value, expected in [(config['proven']['ansible'], True), ('\t'.join(reversed(ANSIBLE_RESOURCES)), True),
                                    *((value, False) for value in invalid)]:
                with self.subTest(value=value):
                    config['proven'] = {} if value is None else {'ansible': value}
                    lock.write_text(json.dumps(config))
                    result = subprocess.run(['bash', launcher, 'ans'], env=env, capture_output=True, text=True)
                    if expected:
                        self.assertEqual(result.returncode, 0, result.stderr)
                        self.assertEqual(result.stdout.split(), value.split())
                        self.assertCountEqual(result.stdout.split(), ANSIBLE_RESOURCES)
                    else:
                        self.assertNotEqual(result.returncode, 0)
                        self.assertEqual(result.stdout, '')


class Addresses(unittest.TestCase):
    def test_only_the_management_api_is_called(self):
        endpoint = 'http://globalstack:4770'
        with mock.patch.dict(os.environ, {'GLOBALSTACK_ENDPOINT': endpoint}), mock.patch.object(arm.opener, 'open') as opened:
            for url in ('https://outside.test/next', f'{endpoint}.outside.test/x', 'https://management.azure.com.outside.test/x',
                        'file:///etc/passwd'):
                with self.subTest(url=url), self.assertRaisesRegex(SystemExit, 'refusing to send'):
                    arm.fetch(url)
            opened.assert_not_called()

    def test_unexpected_status_includes_the_response(self):
        endpoint = 'http://globalstack:4770'
        with mock.patch.dict(os.environ, {'GLOBALSTACK_ENDPOINT': endpoint}):
            for body in (b'{"error": "first ARM detail"}', b'{"error": "second ARM detail"}', b'plain ARM detail'):
                error = HTTPError(f'{endpoint}/failed', 409, 'Conflict', {}, io.BytesIO(body))
                with self.subTest(body=body), mock.patch.object(arm.opener, 'open', side_effect=error):
                    with self.assertRaises(SystemExit) as failure:
                        arm.call('DELETE', '/failed')
                    self.assertIn('answered 409, expected 200', str(failure.exception))
                    self.assertIn(body.decode(), str(failure.exception))

    def test_a_redirect_is_not_followed(self):
        asked = []

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                asked.append((self.server.server_port, self.path))
                self.send_response(int(self.path[1:4]) if self.path != '/elsewhere' else 200)
                self.send_header('location', f'http://127.0.0.1:{other.server_port}/elsewhere')
                self.send_header('content-length', '0')
                self.end_headers()

            def log_message(self, *args):
                pass

        server, other = [ThreadingHTTPServer(('127.0.0.1', 0), Handler) for _ in range(2)]
        for one in (server, other):
            threading.Thread(target=one.serve_forever, daemon=True).start()
            self.addCleanup(one.server_close)
            self.addCleanup(one.shutdown)
        with mock.patch.dict(os.environ, {'GLOBALSTACK_ENDPOINT': f'http://127.0.0.1:{server.server_port}', 'no_proxy': '*'}):
            for status in (301, 302, 303, 307, 308):
                with self.subTest(status=status), self.assertRaisesRegex(SystemExit, 'redirected'):
                    arm.fetch(f'/{status}')
        self.assertEqual({port for port, _ in asked}, {server.server_port})


class PinRefresh(unittest.TestCase):
    def test_lock_is_replaced_only_on_success(self):
        readme = Path(__file__).with_name('README.md').read_text()
        example, = re.findall(r'```bash\n([^`]*--pins[^`]*)```', readme)
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            scratch = folder / 'scratch'
            scratch.mkdir()
            sentinel = scratch / 'pins'
            sentinel.write_text('unrelated data')
            lock = folder / 'ansible-requirements.txt'
            lock.write_text('old pins')
            generator = folder / 'prepare-ansible.sh'
            generator.write_text('[[ -d "$1" && "$2" == --pins ]] || exit 2\nprintf "new pins"\nexit "$GENERATOR_STATUS"\n')
            for status, expected in ((1, 'old pins'), (0, 'new pins')):
                with self.subTest(status=status):
                    result = subprocess.run(['bash', '-c', example.replace('/tmp/pins', '"$TMPDIR/pins"')],
                                            env={**os.environ, 'f': directory, 'TMPDIR': str(scratch),
                                                 'GENERATOR_STATUS': str(status)}, capture_output=True)
                    self.assertEqual(result.returncode, status, result.stderr)
                    self.assertEqual(sentinel.read_text(), 'unrelated data')
                    self.assertEqual(lock.read_text(), expected)
                    self.assertEqual(list(scratch.iterdir()), [sentinel])
                    self.assertEqual(set(folder.iterdir()), {scratch, lock, generator})


class Verdict(unittest.TestCase):
    """refused() has to look at what ended the command, not at what it printed on the way."""

    def refused(self, output, expected='EXPECTED'):
        script = 'source "$0/negatives.sh"; refused case "$1" bash -c \'printf "%s\\n" "$1"; exit 1\' - "$2"'
        return subprocess.run(['bash', '-c', script, os.path.dirname(os.path.abspath(__file__)), expected, output],
                              capture_output=True).returncode == 0

    def test_the_last_failure_counts(self):
        recap = 'PLAY RECAP ***\nlocalhost    : ok=1    changed=0'
        self.assertTrue(self.refused(f'fatal: EXPECTED\n\n{recap}'))
        self.assertTrue(self.refused('ERROR: EXPECTED\n    indented detail\n[notice] a newer pip'))
        self.assertTrue(self.refused('ERROR: packages\n    Expected EXPECTED'))
        result = 'fatal: [h]: FAILED! => {\n    "msg": "EXPECTED"\n}'
        self.assertTrue(self.refused(f'[ERROR]: failed\n\n{result}\n\n{recap}'))
        self.assertFalse(self.refused(f'{result}\n...ignoring\n{recap}'))
        self.assertFalse(self.refused(f'{result}\n...ignoring\nfatal: [h]: FAILED! => {{\n    "msg": "unrelated"\n}}\n{recap}'))
        for output in (f'fatal: EXPECTED\n...ignoring\nfatal: unrelated\n{recap}', f'fatal: EXPECTED\n...ignoring\n{recap}',
                       'EXPECTED\nunrelated', 'Traceback\n  EXPECTED\nKeyError: other'):
            with self.subTest(output=output):
                self.assertFalse(self.refused(output))


class Shards(unittest.TestCase):
    """Split between jobs, every check has to run in exactly one of them."""

    def run_shard(self, shard):
        script = ('source "$0/negatives.sh"; work=$(mktemp -d); say() { echo "ran $1"; }; '
                  'for c in a b c d e; do together say "$c"; done; settle; s=$?; rm -r "$work"; exit $s')
        return subprocess.run(['bash', '-c', script, os.path.dirname(os.path.abspath(__file__))], capture_output=True,
                              text=True, env={**os.environ, 'GSC_SHARD': shard})

    def test_every_check_runs_once(self):
        ran = [line for shard in ('1/2', '2/2') for line in self.run_shard(shard).stdout.splitlines() if line.startswith('ran ')]
        self.assertEqual(sorted(ran), [f'ran {c}' for c in 'abcde'])

    def test_a_wrong_shard_fails(self):
        for shard in ('3/2', '0/2', '1', '1/0'):
            with self.subTest(shard=shard):
                self.assertNotEqual(self.run_shard(shard).returncode, 0)


if __name__ == '__main__':
    unittest.main()
