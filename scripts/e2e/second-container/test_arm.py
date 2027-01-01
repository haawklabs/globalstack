"""Wrong inputs for the rules of arm.py and for the verdict of negatives.sh. No containers: python3 test_arm.py"""
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import arm

GROUP = '/subscriptions/s/resourceGroups/g'
REFUSAL = (f"(ScopeLocked) The scope '{GROUP}' cannot perform delete operation because following scope(s) are locked: "
           f"'{GROUP}'. Please remove the lock and try again.")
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

    def step(self, name, report, resource, log=None, properties='{"location": "eastus"}'):
        def fetch(url, method='GET', body=None):
            if 'eventtypes' in url:
                return 200, log or answered(), {}
            return (404, {}, {}) if resource is None else (200, resource, {})

        with mock.patch.object(arm, 'fetch', fetch), mock.patch.object(sys, 'stdin', io.StringIO(json.dumps(report))):
            arm.step(name, GROUP, 'v', properties)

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
        with mock.patch('sys.stdout', io.StringIO()):
            arm.complete('g')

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

    def test_refusal(self):
        other = REFUSAL.replace("resourceGroups/g'", "resourceGroups/other'")
        for message in ('Expected ScopeLocked but got Timeout', 'ScopeLocked', other, REFUSAL.replace('delete', 'write'),
                        REFUSAL.replace(f"'{GROUP}'. Please", f"'{GROUP}', '{GROUP}/x'. Please")):
            with self.subTest(message=message):
                self.setUp()
                self.refuses('refused', 'does not say that the lock', {**REFUSED, 'msg': message})
        for log in ({'value': []}, answered('OK'), answered(code='Timeout'), answered('GatewayTimeout')):
            with self.subTest(log=log):
                self.setUp()
                self.refuses('refused', 'the server answered the delete with', log=log)

    def test_order_and_completion(self):
        with self.assertRaisesRegex(SystemExit, 'came after: nothing'):
            self.step('create', CHANGED, stored('initial'))
        self.step('start', SAME, None)
        for names, expected in ((('g',), 'steps done: start'), (('absent',), 'steps done: none'), ((), 'no resources were named')):
            with self.assertRaisesRegex(SystemExit, expected):
                arm.complete(*names)


class Addresses(unittest.TestCase):
    def test_only_the_management_api_is_called(self):
        endpoint = 'http://globalstack:4770'
        with mock.patch.dict(os.environ, {'GLOBALSTACK_ENDPOINT': endpoint}), mock.patch('urllib.request.urlopen') as urlopen:
            for url in ('https://outside.test/next', f'{endpoint}.outside.test/x', 'https://management.azure.com.outside.test/x',
                        'file:///etc/passwd'):
                with self.subTest(url=url), self.assertRaisesRegex(SystemExit, 'refusing to send'):
                    arm.fetch(url)
            urlopen.assert_not_called()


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
