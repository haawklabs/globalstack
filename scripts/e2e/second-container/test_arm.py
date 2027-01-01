"""Wrong inputs for the rules of arm.py and for the verdict of negatives.sh. No containers: python3 test_arm.py"""
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

import arm

GROUP = '/subscriptions/s/resourceGroups/g'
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
                return 200, {}, {}
            if 'eventtypes' in url:
                return 200, log or answered(), {}
            return (status or 404, {}, {}) if resource is None else (status or 200, resource, {})

        with mock.patch.object(arm, 'fetch', fetch), mock.patch.object(sys, 'stdin', io.StringIO(json.dumps(report))):
            arm.step(name, GROUP, 'v', properties, lead)

    def refuses(self, at, expected, report=None, resource=..., **other):
        """The good lifecycle up to the named step, then that step with one wrong input."""
        for name, good_report, good_resource in GOOD:
            if name == at:
                with self.assertRaises(SystemExit) as failure:
                    self.step(name, good_report if report is None else report, good_resource if resource is ... else resource, **other)
                self.assertIn(expected, str(failure.exception))
                return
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

    def test_provisioning(self):
        for state in (None, '', 'Failed', 'Canceled'):
            with self.subTest(state=state):
                self.setUp()
                self.refuses('create', f'ended provisioning as {state}', resource=stored('initial', provisioningState=state))
        for properties in ({}, {'properties': None}):
            with self.subTest(properties=properties):
                self.setUp()
                self.refuses('create', 'ended provisioning as None', resource={**stored('initial'), 'properties': None, **properties})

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
                    return accepted, None, {'location': 'https://management.azure.com/operation'}
                if url.endswith('/operation'):
                    return 200, {'status': operation}, {}
                seen.append(url)
                return (before if len(seen) == 1 else after), None, {}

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


def recorded(client, **changes):
    """The activity log of a run: the marks of every step around the script's own requests, the client's between them."""
    entries = []

    def request(method, path=None, status=None, written=(), removed=()):
        if method in ('late', 'orphan'):  # A write recorded after its request's answer, or by no recorded request.
            entries.append({'seq': len(entries) + 1, 'phase': 'marker', 'operation': 'GlobalStack/grader/lateWrite',
                            'arrival': len(entries) - 1 if method == 'late' else None, 'written': [GROUP], 'removed': []})
            return
        seq = len(entries) + 1
        entries.append({'seq': seq, 'phase': 'arrival', 'method': method, 'path': path + '?api-version=v'})
        if '_globalstack' in path:
            entries[-1]['path'] = path
        if status is not None:
            entries.append({'seq': seq + 1, 'phase': 'completion', 'arrival': seq, 'status': status,
                            'written': list(written), 'removed': list(removed)})

    for edge in ('begin', 'end'):  # The test's cleanup, marked with a bare name.
        request('GET', f'/_globalstack/health?mark={edge}&step=purge&of=gs-vault', 200)
    for step in arm.STEPS:
        for one in client.get(step, []):
            request(*one)
        request('GET', f'/_globalstack/health?mark=begin&step={step}&of={GROUP}', 200)
        request('PUT', OWN, 200, [GROUP])  # The script's own requests prove nothing about the client.
        request('GET', f'/_globalstack/health?mark=end&step={step}&of={GROUP}', 200)
    return {'count': len(entries), 'dropped': 0, 'refused': 0, 'unrecorded': 0, 'entries': entries, **changes}


class Proof(unittest.TestCase):
    def prove(self, record, *names):
        with tempfile.NamedTemporaryFile('w') as file, mock.patch('sys.stdout', io.StringIO()):
            json.dump(record, file)
            file.flush()
            arm.proven(file.name, *(names or ['g']))

    def refuses(self, expected, record, *names):
        with self.assertRaises(SystemExit) as failure:
            self.prove(record, *names)
        self.assertIn(expected, str(failure.exception))

    def test_the_clients_own_requests_prove_the_lifecycle(self):
        self.prove(recorded(CLIENT))

    def test_a_step_that_only_reports(self):
        for step in arm.STEPS:
            with self.subTest(step=step):
                self.refuses(f'g: the {step} step:', recorded({**CLIENT, step: []}))

    def test_requests_that_do_not_count(self):
        for step, requests, expected in (
                ('repeat', [('GET', f'{GROUPS}/other', 200, [])], 'read nothing'),
                ('repeat', [('GET', OWN, 404, [])], 'read nothing'),
                ('read', [('GET', OWN, 500, [])], 'read nothing'),
                ('repeat', READ + WRITE, 'change something: PUT'),
                ('repeat', [('GET', OWN, 200, [GROUP])], 'change something: GET'),
                ('read', [('GET', OWN, 200, [], [GROUP])], 'change something: GET'),
                ('read', READ + [('HEAD', OWN, 200, [GROUP])], 'change something: HEAD'),
                ('repeat', READ + [('late',)], 'change something: GET'),
                ('repeat', READ + [('orphan',)], 'change something: a write of no recorded request'),
                ('listed', [('GET', GROUPS, 404, [])], 'read nothing'),
                ('start', [('GET', GROUPS, 404, [])], 'read nothing'),
                ('list', [('GET', GROUPS, 404, [])], 'read nothing'),
                ('list', READ + [('DELETE', f'{GROUPS}/other', 200, [])], 'change something: DELETE'),
                ('read', READ + [('POST', f'{OWN}/x', 200, [GROUP])], 'change something: POST'),
                ('read', READ + [('GET', OWN)], 'no answer'),
                ('refused', [('DELETE', OWN, 409, [], [GROUP])], 'change during the refused delete'),
                ('refused', [('GET', OWN, 200, [GROUP]), ('DELETE', OWN, 409, [])], 'change during the refused delete'),
                ('refused', [('DELETE', OWN, 409, []), ('late',)], 'change during the refused delete'),
                ('delete', [('DELETE', OWN, 202, [])], 'no delete'),
                ('create', READ, 'no write'),
                ('create', [('PUT', OWN, 400, [])], 'no write'),
                ('update', [('PUT', OWN, 200, [])], 'no write'),
                ('update', [('PUT', f'{GROUPS}/other', 200, [f'{GROUPS}/other'])], 'no write'),
                ('refused', [('DELETE', OWN, 202, [])], 'not 409'),
                ('refused', [('DELETE', OWN, 409, []), ('DELETE', OWN, 202, [])], 'not 409'),
                ('delete', [('DELETE', OWN, 409, [])], 'no delete')):
            with self.subTest(step=step, requests=requests):
                self.refuses(expected, recorded({**CLIENT, step: requests}))

    def test_a_cut_or_dropped_record(self):
        whole = recorded(CLIENT)
        cut_path = [{**whole['entries'][0], 'truncated': True}, *whole['entries'][1:]]
        for changes in ({'dropped': 1}, {'refused': 1}, {'unrecorded': 1}, {'count': whole['count'] + 1},
                        {'entries': whole['entries'][1:]}, {'entries': cut_path}):
            with self.subTest(changes=list(changes)):
                self.refuses('cut or incomplete', {**whole, **changes})

    def test_completion(self):
        self.refuses('absent did not complete the lifecycle, steps done: none', recorded(CLIENT), 'g', 'absent')
        half = recorded(CLIENT)
        half['entries'] = half['entries'][:10]  # The read, the marks and the script's request of the first step.
        self.refuses('steps done: none', {**half, 'count': 10})
        with self.assertRaisesRegex(SystemExit, 'no resources were named'):
            arm.proven('unused')


class Addresses(unittest.TestCase):
    def test_only_the_management_api_is_called(self):
        endpoint = 'http://globalstack:4770'
        with mock.patch.dict(os.environ, {'GLOBALSTACK_ENDPOINT': endpoint}), mock.patch.object(arm.opener, 'open') as opened:
            for url in ('https://outside.test/next', f'{endpoint}.outside.test/x', 'https://management.azure.com.outside.test/x',
                        'file:///etc/passwd'):
                with self.subTest(url=url), self.assertRaisesRegex(SystemExit, 'refusing to send'):
                    arm.fetch(url)
            opened.assert_not_called()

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
