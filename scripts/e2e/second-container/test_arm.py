"""Wrong inputs for the rules of arm.py and for the verdict of negatives.sh. No containers: python3 test_arm.py"""
import hashlib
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

    def test_report_diagnostics_exclude_values(self):
        for step, report, body in (
            ('repeat', {'changed': 'SECRET_SENTINEL', 'msg': 'SECRET_SENTINEL'}, stored('initial')),
            ('repeat', SAME, stored('initial', nested={'key': 'SECRET_SENTINEL'})),
        ):
            self.setUp()
            self.step('start', SAME, None)
            self.step('create', CHANGED, stored('initial'))
            with self.assertRaises(SystemExit) as failure:
                self.step(step, report, body)
            self.assertNotIn('SECRET_SENTINEL', str(failure.exception))

    def test_unchanged_steps_reject_changed_reports(self):
        for step in ('read', 'listed', 'refused', 'list'):
            with self.subTest(step=step):
                self.setUp()
                report = next(report for name, report, _ in GOOD if name == step)
                self.refuses(step, f'the {step} step reported', {**report, 'changed': True})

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
        self.refuses('create', 'differing properties: location', properties='{"location": "westus"}')
        self.setUp()
        self.refuses('create', 'differing properties: properties.subnets', resource=stored('initial', subnets=[1]),
                     properties='{"properties": {"subnets": []}}')
        self.setUp()
        self.refuses('create', 'no properties were given', properties='{}')
        self.setUp()
        self.refuses('repeat', 'differing properties: other', resource={**stored('initial'), 'extra': None})
        self.setUp()
        self.refuses('update', 'differing properties: tags', resource=stored('initial'))
        self.setUp()
        self.refuses('delete', 'answered 200, not 404', resource=stored('updated'))
        self.setUp()
        self.refuses('repeat', 'answered 404, not 200', resource=None)
        self.setUp()
        self.refuses('refused', 'differing properties: tags', resource={
            **stored('updated'), 'tags': {'stage': 'updated', 'drift': 'yes'},
        })

    def test_another_resource_and_other_statuses(self):
        self.refuses('create', 'the answer is about', resource={**stored('initial'), 'id': f'{GROUP}x'})
        self.setUp()
        self.refuses('create', 'the answer is about a different resource', resource={k: v for k, v in stored('initial').items() if k != 'id'})
        self.setUp()
        self.refuses('create', 'the resource answered 500, not 200', resource=..., status=500)
        self.setUp()
        self.refuses('start', 'answered 500, not 404', status=500)
        self.setUp()
        self.refuses('create', 'differing properties: properties.sku', properties='{"properties": {"sku": "s"}}')
        self.setUp()
        self.refuses('update', 'differing properties: tags', resource={**stored('updated'), 'tags': {}})
        self.setUp()
        self.refuses('refused', 'reported skipped=False, changed=False, failed=False', SAME)  # The lock did not hold.
        for event in ({'resourceId': f'{GROUP}x'}, {'eventName': {'value': 'BeginRequest'}}, {'httpRequest': {'method': 'PUT'}}):
            with self.subTest(event=event):
                self.setUp()
                self.refuses('refused', 'answered the delete with an unexpected status', log={'value': [{**answered()['value'][0], **event}]})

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


def sealed(entries, **changes):
    """A log as the grader seals it: the entries chained by their hashes, the seal entry last, and the receipt of it."""
    entries = [*entries, {'phase': 'seal', 'listener': 'grader', 'stateHash': hashlib.sha256(b'[]').hexdigest(), 'resources': 0}]
    head = 'genesis'
    for seq, entry in enumerate(entries, 1):
        entry = entries[seq - 1] = {'seq': seq, **{key: value for key, value in entry.items() if key not in ('seq', 'hash')}}
        head = hashlib.sha256((head + json.dumps(entry, separators=(',', ':'), ensure_ascii=False)).encode()).hexdigest()
        entry['hash'] = head
    receipt = {'chainId': 'c', 'genesis': 'genesis', 'head': head, 'count': len(entries), 'stateHash': hashlib.sha256(b'[]').hexdigest(), 'resources': 0,
               'drained': True, 'cut': 0, 'refused': 0}
    return {'chainId': 'c', 'receipt': receipt, 'refused': 0, 'entries': entries, 'inventory': {'count': 0, 'value': [], 'nextAfter': None}, **changes}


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

    lock = arm.lock(GROUP).split('?')[0]
    for step in arm.STEPS:
        if step in ('refused', 'delete'):
            helper = 'lock' if step == 'refused' else 'unlock'
            mark('begin', helper, GROUP)
            if helper == 'lock':
                request('PUT', lock, 201, [lock])
            else:
                request('DELETE', lock, 200, [], [lock])
            mark('end', helper, GROUP)
        for one in client.get(step, []):
            request(*one)
        mark('begin', step, GROUP)
        request('GET', OWN, 404 if step in ('start', 'delete', 'list') else 200)
        mark('end', step, GROUP)
    return entries


class Proof(unittest.TestCase):
    def prove(self, log, *names):
        with tempfile.NamedTemporaryFile('w') as file, mock.patch('sys.stdout', io.StringIO()):
            json.dump(log, file)
            file.flush()
            arm.proven(file.name, *(names or [GROUP]))

    def refuses(self, expected, log, *names):
        with self.assertRaises(SystemExit) as failure:
            self.prove(log, *names)
        self.assertIn(expected, str(failure.exception))

    def run_with(self, **steps):
        return sealed(recorded({**CLIENT, **steps}))

    def test_wrong_target_and_collateral_effects(self):
        for step, extra in (
            ('create', [('PUT', OWN + 'x', 200, [GROUP])]),
            ('create', [('PUT', OWN, 200, [GROUP, GROUP + 'x'])]),
            ('repeat', READ + [('POST', OWN + '/unknown', 200, [])]),
            ('delete', CLIENT['delete'] + [('late',)]),
        ):
            with self.subTest(step=step, extra=extra), self.assertRaises(SystemExit):
                self.prove(self.run_with(**{step: extra}))

    def test_scenario_configuration(self):
        group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-gs-ansible'
        ids = [group, group + '/providers/Microsoft.Storage/storageAccounts/store',
               group + '/providers/Microsoft.KeyVault/vaults/vault',
               group + '/providers/Microsoft.Network/virtualNetworks/network']
        with tempfile.NamedTemporaryFile('w+') as file:
            incomplete = [ids[:i] + ids[i + 1:] for i in range(len(ids))]
            wrong_type = [*ids[:3], ids[3].replace('Microsoft.Network', 'Microsoft.Storage')]
            for value in (None, '', [], *incomplete, ids[:3] + ids[:1], wrong_type):
                with self.subTest(value=value):
                    file.seek(0)
                    json.dump({'proven': {'ansible': value}}, file)
                    file.truncate()
                    file.flush()
                    with self.assertRaises(SystemExit):
                        arm.scenario(file.name)
            file.seek(0)
            json.dump({'proven': {'ansible': ids}}, file)
            file.truncate()
            file.flush()
            self.assertEqual(arm.scenario(file.name), [item.lower() for item in ids])

    def test_effect_after_observation(self):
        entries = recorded({**CLIENT, 'delete': [('DELETE', OWN, 202, []), ('late',)]})
        index = next(i for i, entry in enumerate(entries) if entry.get('operation'))
        late = entries.pop(index)
        entries.insert(index + 4, {**late, 'written': [], 'removed': [GROUP]})
        for i, entry in enumerate(entries):
            if entry['phase'] == 'completion':
                entry['arrival'] = i
        with self.assertRaises(SystemExit):
            self.prove(sealed(entries))

    def test_pagination_must_advance(self):
        with mock.patch.object(arm, 'call', side_effect=[
            ({'value': [], 'nextLink': '/again'}, {}), ({'value': [], 'nextLink': '/again'}, {})
        ]), self.assertRaises(SystemExit):
            arm.deletions(GROUP)

    def test_wrong_scope_and_recreation_after_final_read(self):
        for old, new in (('/s/', '/other/'), ('resourcegroups/g', 'resourcegroups/other')):
            with self.subTest(old=old):
                entries = json.loads(json.dumps(recorded(CLIENT)).replace(old, new).replace(old.replace('resourcegroups', 'resourceGroups'), new))
                self.refuses('invalid lifecycle mark', sealed(entries))
        trace = recorded(CLIENT)
        deletion = next(entry['arrival'] for entry in trace if entry.get('removed') == [GROUP])
        trace.append({'phase': 'marker', 'operation': 'GlobalStack/grader/lateWrite',
                      'arrival': deletion, 'written': [GROUP], 'removed': []})
        self.refuses('unexpected or late resource effect', sealed(trace))

    def test_delete_must_follow_its_helper(self):
        for step, helper in (('refused', 'lock'), ('delete', 'unlock')):
            entries = recorded(CLIENT)
            start = next(i for i, entry in enumerate(entries) if f'mark=begin&step={helper}&' in entry.get('path', ''))
            entries[start:start + 8] = entries[start + 6:start + 8] + entries[start:start + 6]
            for i, entry in enumerate(entries):
                if entry['phase'] == 'completion':
                    entry['arrival'] = i
            with self.subTest(step=step):
                self.refuses('client activity before', sealed(entries))

    def test_helper_cannot_hide_collateral_writes(self):
        trace = recorded(CLIENT)
        observation = next(entry for entry in trace if entry.get('method') == 'PUT' and '/locks/' in entry.get('path', ''))
        answer = trace[trace.index(observation) + 1]
        answer['written'].append('/subscriptions/s/resourceGroups/other')
        self.refuses('invalid lock operation', sealed(trace))

    def test_final_inventory(self):
        for inventory in (None, {'count': 0, 'value': []},
                          {'count': 1, 'value': [{'id': GROUP}], 'nextAfter': None}):
            self.refuses('sealed resource inventory', {**self.run_with(), 'inventory': inventory})

    def test_read_only_post_within_repeat(self):
        storage = OWN + '/providers/microsoft.storage/storageaccounts/store'
        window = [('POST', storage + '/listkeys', set(), {'status': 200, 'effects': []}),
                  ('GET', OWN, set(), {'status': 200, 'seq': 2, 'effects': []})]
        self.assertEqual(arm.unproven('repeat', OWN, window, 3, {OWN, storage}),
                         (None, {'status': 200, 'sequence': 2}))

    def test_effects_visited_once(self):
        entries = recorded(CLIENT)
        arrival = next(i for i, entry in enumerate(entries, 1) if entry.get('method') == 'PUT' and entry['path'].startswith(OWN))
        class Counted(str):
            visits = 0

            def lower(self):
                Counted.visits += 1
                return super().lower()

        markers = [{'phase': 'marker', 'operation': 'GlobalStack/grader/lateWrite',
                    'arrival': arrival, 'written': [Counted(GROUP)], 'removed': []} for _ in range(2000)]
        requests = list(arm.requests(sealed(entries + markers)))
        self.assertEqual(Counted.visits, len(markers))
        self.assertEqual(sum(len(answer['effects']) for _, _, _, answer in requests), len(markers) + 5)

    def test_the_clients_own_requests_prove_the_lifecycle(self):
        self.prove(self.run_with())
        self.prove(self.run_with(start=[('GET', GROUPS, 200, [])], list=[('GET', OWN, 404, [])]))

    def test_a_late_write_belongs_to_its_delete(self):
        entries = recorded({**CLIENT, 'delete': [('DELETE', OWN, 202, []), ('late',)]})
        late = next(entry for entry in entries if entry.get('operation'))
        late.update(written=[], removed=[GROUP])
        self.prove(sealed(entries))

    def test_group_can_reuse_the_named_read(self):
        entries = recorded({**CLIENT, 'listed': [('GET', '/subscriptions', 200, [])]})
        for entry in entries:
            if '&step=listed&' in entry.get('path', ''):
                entry['path'] += '&reuse=read'
        with tempfile.NamedTemporaryFile('w') as file:
            json.dump(sealed(entries), file)
            file.flush()
            steps = arm.proven(file.name, GROUP)['steps'][GROUP.lower()]
        self.assertEqual(steps['read'], steps['listed'])

    def test_service_list_requires_its_collection(self):
        resource = OWN + '/providers/microsoft.storage/storageaccounts/test'
        answer = {'status': 200, 'seq': 3, 'effects': []}
        for step in ('start', 'listed', 'list'):
            for path, query, accepted in (
                (resource, set(), False),
                (resource.rsplit('/', 1)[0], {'api-version'}, True),
                (resource.rsplit('/', 1)[0], {'$filter'}, False),
                (resource.rsplit('/', 1)[0].replace('/subscriptions/s/', '/subscriptions/other/'), set(), False),
            ):
                with self.subTest(step=step, path=path, query=query):
                    _, proof = arm.unproven(step, resource, [('GET', path, query, answer)], 4, {resource})
                    self.assertEqual(proof is not None, accepted)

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
                ('update', [('PUT', f'{GROUPS}/other', 200, [f'{GROUPS}/other'])], 'change something'),
                ('refused', [('DELETE', OWN, 202, [])], 'not 409'),
                ('refused', [('DELETE', OWN, 409, []), ('DELETE', OWN, 202, [])], 'not 409'),
                ('refused', [('DELETE', OWN, 409, [], [GROUP])], 'change during the refused delete'),
                ('refused', [('GET', OWN, 200, [GROUP]), ('DELETE', OWN, 409, [])], 'change during the refused delete'),
                ('refused', [('DELETE', OWN, 409, []), ('late',)], 'change during the refused delete'),
                ('delete', [('DELETE', OWN, 409, [])], 'no delete'),
                ('delete', [('DELETE', OWN, 202, [])], 'no delete'),
                ('delete', [('DELETE', OWN, 202, []), ('POST', f'{OWN}/x', 200, [], [GROUP])], 'change something')):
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
                       {'head': 'x'}, {'count': receipt['count'] + 1}, {'chainId': 'x'}, {'stateHash': 'x'}):
            with self.subTest(change=change):
                self.refuses('arm:', {**whole, 'receipt': {**receipt, **change}})
        for name, change in (('log full', {'refused': 1}), ('another chain', {'chainId': 'x'}), ('cut short', {'entries': entries[:-1]}),
                             ('one missing', {'entries': entries[1:]}), ('empty', {'entries': []})):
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
        self.refuses('absent did not complete the lifecycle, steps done: none', self.run_with(), GROUP, GROUP + '/absent')
        self.refuses('steps done: none', sealed([]))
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


class Harness(unittest.TestCase):
    def test_invalid_invocations_preserve_evidence(self):
        here = Path(__file__).resolve().parent
        with tempfile.TemporaryDirectory() as directory:
            report = Path(directory) / 'last-pass.json'
            env = {**os.environ, 'GSC_EVIDENCE': str(report), 'GSC_CLIENT_KIT': directory,
                   'GSC_EMULATOR_IMAGE': 'invalid'}
            for caller, args, status in (
                (here.parent / 'second-container-clients.sh', ['--ansible'], 2),
                (here / 'ansible-negative.sh', [], 70),
            ):
                with self.subTest(caller=caller.name):
                    report.write_text('sentinel')
                    result = subprocess.run(['bash', str(caller), *args], env=env, capture_output=True)
                    self.assertEqual(result.returncode, status)
                    self.assertEqual(report.read_text(), 'sentinel')

    def test_preparation_refuses_a_noexec_kit(self):
        script = Path(__file__).resolve().with_name('prepare-ansible.sh')
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            for name, command in {'stat': "echo 'tmpfs 4096 524288'",
                                  'findmnt': "echo 'rw,nosuid,nodev,noexec'",
                                  'curl': 'echo download-started >&2; exit 1',
                                  'docker': 'exit 99'}.items():
                stub = folder / name
                stub.write_text(f'#!/bin/bash\n{command}\n')
                stub.chmod(0o755)
            for args in ([], ['--pins']):
                result = subprocess.run(['bash', str(script), str(folder), *args],
                                        env={**os.environ, 'PATH': directory + ':' + os.environ['PATH']},
                                        capture_output=True, text=True)
                self.assertEqual(result.returncode, 70)
                self.assertIn('must allow native Python imports', result.stderr)
                self.assertNotIn('download-started', result.stderr)

    def test_invalid_fixed_configuration_stops_before_docker(self):
        runner = Path(__file__).resolve().parent.parent / 'second-container-clients.sh'
        with tempfile.TemporaryDirectory() as directory:
            fake = Path(directory, 'docker')
            fake.write_text('#!/bin/bash\necho docker-started >&2\nexit 1\n')
            fake.chmod(0o755)
            answer = subprocess.run(['bash', str(runner), '--ansible', directory, str(runner.parent), 'test'],
                                    env={**os.environ, 'PATH': directory + ':' + os.environ['PATH'],
                                         'GSC_EMULATOR_IMAGE': 'test'},
                                    capture_output=True, text=True)
            self.assertNotEqual(answer.returncode, 0)
            self.assertNotIn('docker-started', answer.stderr)
            self.assertIn('invalid scenario', answer.stderr)


    def test_generic_command_keeps_run_options_and_stdin(self):
        runner = Path(__file__).resolve().parent.parent / 'second-container-clients.sh'
        script = """#!/bin/bash
case "$1 $2" in
  'network create'|'network ls'|'container ls') exit 0 ;;
  'network inspect') echo 'true isolated' ;;
  'image inspect') echo image ;;
  'inspect -f') if [[ $3 == '{{.Image}}' ]]; then echo image; exit; fi; printf '%s-net \\n' "${@: -1}" | sed 's/-emulator-net/-net/' ;;
  'ps -a') printf '%s-emulator\\n' "$4" | sed -e 's/^network=//' -e 's/-net-emulator/-emulator/' ;;
  'run --rm')
    [[ " $* " == *' --sig-proxy=false '* && " $* " == *' -i '* ]] || exit 125
    exec bash
    ;;
  'run --label')
    if [[ "$*" == *closed=globalstack:10020 ]]; then
      echo exposed >&2
      exit 1
    fi
    exit 0
    ;;
  create*) echo workload-started >&2; exit 72 ;;
  exec*)
    case "${*:3}" in
      *--for-container*) echo "export HTTPS_PROXY='http://globalstack:4770'" ;;
      *certificate*) echo 'BEGIN CERTIFICATE' ;;\n      *' - chain') if [[ -n ${GSC_FAKE_NO_GRADER:-} ]]; then echo grader-unavailable >&2; exit 1; fi; echo mock-chain ;;
    esac
    ;;
  *) exit 125 ;;
esac
"""
        with tempfile.TemporaryDirectory() as directory:
            timer = Path(directory, 'timeout')
            timer.write_text('#!/bin/bash\nif [[ "$*" == *"--sig-proxy=false"* ]]; then\n'
                             '  [[ $3 == 900s ]] || exit 124\nfi\nshift 3\nexec "$@"\n')
            timer.chmod(0o755)
            fake = Path(directory, 'docker')
            fake.write_text(script)
            fake.chmod(0o755)
            env = {**os.environ, 'PATH': directory + ':' + os.environ['PATH'],
                   'GSC_EMULATOR_IMAGE': 'image', 'GSC_PROVE': ''}
            result = subprocess.run(['bash', str(runner), '--client', '--sig-proxy=false', '-i', 'image', 'sh'],
                                    input='echo stdin-arrived; exit 19\n', text=True, capture_output=True, env=env)
            exposed = subprocess.run(['bash', str(runner), '--ansible', directory,
                                      str(Path(__file__).resolve().parent), 'image'],
                                     text=True, capture_output=True, env=env)
            self.assertEqual(exposed.returncode, 1, exposed.stderr)
            self.assertIn('exposed', exposed.stderr)
            self.assertNotIn('workload-started', exposed.stderr)
            missing = subprocess.run(['bash', str(runner), '--ansible', directory,
                                      str(Path(__file__).resolve().parent), 'image'],
                                     text=True, capture_output=True, env={**env, 'GSC_FAKE_NO_GRADER': '1'})
            self.assertEqual(missing.returncode, 1)
            self.assertIn('grader-unavailable', missing.stderr)
            self.assertNotIn('exposed', missing.stderr)
            self.assertNotIn('workload-started', missing.stderr)
        self.assertEqual(result.returncode, 19, result.stderr)
        self.assertIn('stdin-arrived', result.stdout)

    def test_fixed_client_inspection(self):
        helper = Path(__file__).resolve().with_name('isolation.sh')
        config = {
            'Config': {'User': '65534:65534', 'Healthcheck': {'Test': ['NONE']},
                       'Env': ['HOME=/tmp', 'ANSIBLE_LOCAL_TEMP=/tmp/ansible-local',
                               'ANSIBLE_REMOTE_TEMP=/tmp/ansible-remote']},
            'HostConfig': {'LogConfig': {'Type': 'none'}, 'NetworkMode': 'network', 'ReadonlyRootfs': True, 'CapDrop': ['ALL'], 'CapAdd': [],
                           'SecurityOpt': ['no-new-privileges'], 'Memory': 805306368, 'MemorySwap': 805306368,
                           'NanoCpus': 1000000000, 'PidsLimit': 128, 'Privileged': False,
                           'Tmpfs': {'/tmp': 'rw,nosuid,nodev,size=128m,mode=1777'},
                           'Binds': ['/kit:/setup:ro', '/fixtures:/fixtures:ro', '/ca:/opt/globalstack-ca.crt:ro']},
        }
        command = ['bash', '-c', 'source "$1"; docker() { cat; }; '
                   'require_client_limits test network /kit /fixtures /ca', '-', str(helper)]
        self.assertEqual(subprocess.run(command, input=json.dumps([config]), text=True, capture_output=True).returncode, 0)
        for section, options in config.items():
            for key in options:
                with self.subTest(key=key):
                    altered = {**config, section: {**options, key: 'unexpected'}}
                    result = subprocess.run(command, input=json.dumps([altered]), text=True, capture_output=True)
                    self.assertNotEqual(result.returncode, 0)

    def test_cleanup_requires_removal(self):
        helper = Path(__file__).resolve().with_name('isolation.sh')
        script = """source "$1"
docker() {
  case "$*" in
    'container ls -a -q --filter label=own') echo own-id ;;
    'container rm -f own-id') return "$2" ;;
    'network ls -q --filter label=own') return 0 ;;
    *) return 72 ;;
  esac
}
cleanup_owned own
"""
        for rm_status in ('0', '1'):
            result = subprocess.run(['bash', '-c', script, '-', str(helper), rm_status], capture_output=True)
            self.assertNotEqual(result.returncode, 0)

    def test_cleanup_refuses_unresolved_creation(self):
        with tempfile.TemporaryDirectory() as directory:
            script = """
source "$1/isolation.sh"
operations=$2
timeout() { return 124; }
docker network create delayed || :
docker() { return 0; }
sleep() { return 71; }
cleanup_owned own
"""
            result = subprocess.run(['bash', '-c', script, '-', str(Path(__file__).resolve().parent), directory])
            self.assertNotEqual(result.returncode, 0)

    def test_worker_diagnostics_stay_private(self):
        with tempfile.TemporaryDirectory() as directory:
            script = """
source "$1/negatives.sh"
work=$2
produce() { echo SECRET_SENTINEL; }
together produce checked
settle
"""
            result = subprocess.run(['bash', '-ec', script, '-', str(Path(__file__).resolve().parent), directory],
                                    text=True, capture_output=True)
            self.assertEqual(result.returncode, 0)
            self.assertNotIn('SECRET_SENTINEL', result.stdout + result.stderr)

    def test_native_terminal_structure(self):
        parser = Path(__file__).resolve().with_name('ansible-output.py')
        recap = 'PLAY RECAP *****\nlocalhost : ok=4 changed=1 unreachable=0 failed=1 skipped=0 rescued=0 ignored=0\n'
        fatal = 'fatal: [localhost]: FAILED! => '
        good = fatal + '{"msg":"GSC_INFO_COUNT","result":{"detail":2}}\n' + recap
        for output, expected in (
            (good, 2),
            (fatal + '{\n"result": {\n"msg": "GSC_INFO_COUNT"\n},\n"msg": "other"\n}\n' + recap, 70),
            (fatal + '{"msg":"GSC_INFO_COUNT"\n' + recap, 70),
            (good.replace(recap, 'Unexpected exception\n' + recap), 70),
            (good.replace(recap, fatal + '{"msg":"other"}\n' + recap), 70),
            (recap.replace('failed=1', 'failed=0') + 'Unexpected line\n', 70),
            (recap.replace('failed=1', 'failed=0') + recap, 70),
        ):
            with self.subTest(output=output):
                result = subprocess.run([sys.executable, str(parser)], input=output, text=True, capture_output=True)
                self.assertEqual(result.returncode, expected)

    def test_output_filters_native_results(self):
        filter_file = Path(__file__).resolve().with_name('ansible-output.py')
        good = ('fatal: [localhost]: FAILED! => {\n'
                '    "msg": "arm: gsansstore01: after the create step differing properties: sku.name"\n'
                '}\nPLAY RECAP *****\nlocalhost : ok=4 changed=1 unreachable=0 failed=1 skipped=0 rescued=0 ignored=0\n')
        for output, expected in ((good, 'differing properties: sku.name'),
                                 (good.replace('sku.name', 'SECRET_SENTINEL'), ''),
                                 (good + 'fatal: unexpected SECRET_SENTINEL\n', ''),
                                 (good + 'ERROR! unexpected failure\n', ''),
                                 ('SECRET_SENTINEL' * 100000, '')):
            result = subprocess.run([sys.executable, str(filter_file)], input=output, text=True, capture_output=True)
            self.assertNotIn('SECRET_SENTINEL', result.stdout + result.stderr)
            if expected:
                self.assertIn(expected, result.stdout)
            else:
                self.assertEqual(result.stdout, '')


class Reader(unittest.TestCase):
    def test_valid_pages_reach_grading(self):
        path = Path(__file__).resolve().with_name('record.mjs')
        source = path.read_text()
        log = sealed(recorded(CLIENT))
        chain = '00000000-0000-0000-0000-000000000001'
        head = genesis = hashlib.sha256(f'globalstack-grader-activity:{chain}'.encode()).hexdigest()
        log['entries'][-1].update(time='2027-01-01T00:00:00Z', drained=True, cut=0, refused=0)
        for entry in log['entries']:
            del entry['hash']
            head = hashlib.sha256((head + json.dumps(entry, separators=(',', ':'))).encode()).hexdigest()
            entry['hash'] = head
        log['receipt'].update(chainId=chain, genesis=genesis, head=head, sealed=log['entries'][-1]['time'])
        stub = '''
globalThis.fetch = async url => {
  if (url.includes('seal?')) return Response.json(log.receipt);
  if (url.includes('seal/resources')) return Response.json(log.inventory);
  if (url.includes('summary')) return Response.json({activity: {refused: {count: 0}}});
  const after = Number(new URL(url).searchParams.get('after'));
  const next = Math.min(log.entries.length, after + pageSize);
  return Response.json({...log.receipt, dropped: 0,
    previousHash: after ? log.entries[after - 1].hash : log.receipt.genesis,
    entries: log.entries.slice(after, next), nextAfter: next === log.entries.length ? null : next});
};
'''
        for size in (10000, 10):
            result = subprocess.run(['node', '--input-type=module', '-', chain],
                                    input=f'const log = {json.dumps(log)}; const pageSize = {size};\n' + stub + source,
                                    text=True, capture_output=True, timeout=5,
                                    env={**os.environ, 'GLOBALSTACK_GRADER_PORT': '10020'})
            self.assertEqual(result.returncode, 0, result.stderr)
            collected = json.loads(result.stdout)
            with tempfile.TemporaryDirectory() as directory:
                record = Path(directory, 'record.json')
                command = ['bash', '-o', 'pipefail', '-c',
                           'node "$1" --verify "$2" "$5" | python3 -I "$3" proven - "$4"', '-',
                           str(path), str(record), str(path.with_name('arm.py')), GROUP, chain]
                record.write_text(result.stdout)
                graded = subprocess.run(command, capture_output=True, text=True, timeout=5)
                self.assertEqual(graded.returncode, 0, graded.stderr)
                self.assertEqual(json.loads(graded.stdout)['finalState'], 'empty')
                for target, key, value in (
                    (collected['pages'][0]['entries'][0], 'path', OWN + '?api-version=changed'),
                    (collected['inventory'], 'count', 1),
                    (collected['receipt'], 'sealed', 'wrong'),
                ):
                    old = target[key]
                    target[key] = value
                    record.write_text(json.dumps(collected))
                    rejected = subprocess.run(command, capture_output=True, text=True, timeout=5)
                    self.assertNotEqual(rejected.returncode, 0)
                    self.assertEqual(rejected.stdout, '')
                    target[key] = old

    def test_activity_cursor_and_byte_bound(self):
        path = Path(__file__).resolve().with_name('record.mjs')
        source = path.read_text()
        stub = """
let requests = 0;
globalThis.fetch = async url => {
  if (++requests > 3) { console.error('Unexpected extra request'); throw Error(); }
  const chainId = process.argv.at(-1);
  const receipt = { count: 3, chainId, genesis: 'g', head: 'h' };
  if (url.includes('seal?')) return new Response(JSON.stringify(receipt));
  const failure = process.env.GSC_TEST_PAGE_FAILURE;
  if (failure === 'size') return new Response(new Uint8Array(33 * 1024 * 1024));
  if (failure === 'response') return new Response('', {status: 404});
  const after = Number(new URL(url).searchParams.get('after'));
  if (after === 1) console.error('second page');
  return new Response(JSON.stringify({ ...receipt, dropped: 0, previousHash: after ? 'h' : 'g',
    genesis: failure === 'genesis' ? 'wrong' : receipt.genesis,
    head: failure === 'head' ? 'wrong' : receipt.head,
    entries: [{ hash: 'h' }], nextAfter: 1 }));
};
"""
        for failure in ('cursor', 'size', 'response', 'genesis', 'head'):
            result = subprocess.run(['node', '--input-type=module', '-', 'test-chain'],
                                    input=stub + source, text=True, capture_output=True, timeout=5,
                                    env={**os.environ, 'GLOBALSTACK_GRADER_PORT': '10020',
                                         'GSC_TEST_PAGE_FAILURE': failure})
            self.assertEqual(result.returncode, 1, result.stderr)
            self.assertEqual(result.stdout, '')
            expected = ('second page\n' if failure == 'cursor' else '') + f'grader: evidence failed ({failure})'
            self.assertEqual(result.stderr.strip(), expected)


class Evidence(unittest.TestCase):
    def test_shard_uses_versions_from_the_workloads(self):
        import evidence

        with tempfile.TemporaryDirectory() as directory, mock.patch.dict(os.environ, {'GITHUB_SHA': 'a' * 40}):
            folder = Path(directory)
            results = folder / 'results'
            results.mkdir()
            workload = evidence.roster('workload')
            versions = evidence.expected_inputs()['versions']
            evidence.write(folder / 'versions.json', versions)
            (folder / 'emulator').write_text(f"sha256:{'a' * 64} {'a' * 40} sha256:{'b' * 64}")
            cases = evidence.assigned(2, 2)
            paths = []
            for index, case in enumerate(cases):
                (results / f'{index}.passed').write_text(f'{case}\n')
                (results / f'{index}.refusals').write_text(f'{workload[case]}\t{case}\n')
                if case not in evidence.WITHOUT_OBSERVATION:
                    path = results / f'{index}.versions'
                    evidence.write(path, versions)
                    paths.append(path)

            output = folder / 'shard.json'
            args = (folder, '2/2', len(workload), len(cases), output)
            path = paths[0]
            evidence.write(path, {**versions, 'core': '0.0.0'})
            with self.assertRaises(ValueError):
                evidence.shard(*args)
            self.assertFalse(output.exists())
            path.unlink()
            with self.assertRaises(OSError):
                evidence.shard(*args)
            self.assertFalse(output.exists())
            evidence.write(path, versions)
            evidence.shard(*args)
            self.assertEqual(len(evidence.load(output)['observations']), len(paths))

    def test_requires_complete_shards_and_proof(self):
        import evidence

        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            output = folder / 'final.json'
            commit = 'a' * 40
            resources = sorted(arm.scenario(Path(__file__).with_name('clients.lock.json')))
            steps = {resource: {name: {'status': 409 if name == 'refused' else 200, 'sequence': 7}
                                for name in arm.STEPS} for resource in resources}
            proof = {'commit': commit, 'image': 'sha256:' + 'a' * 64, 'sealHead': 'a' * 64, 'clientId': 'sha256:' + 'c' * 64,
                     'versions': {'core': '2.21.6', 'collection': '4.3.0'}, 'cleanup': 'passed',
                     'isolation': 'passed', 'finalState': 'empty', 'resources': resources, 'steps': steps}
            paths = [folder / f'ansible-shard-{i}' / 'shard.json' for i in (1, 2)]
            for path in paths:
                path.parent.mkdir()
            with mock.patch.dict(os.environ, {'GITHUB_SHA': commit, 'GITHUB_STEP_SUMMARY': str(folder / 'summary')}):
                workload = evidence.roster('workload')
                base = {'total': 2, 'image': proof['image'], 'clientId': proof['clientId'], 'inputs': evidence.expected_inputs(), 'cleanup': 'passed'}
                first, second = [{**base, 'index': i, 'proof': proof if i == 1 else None,
                                  'image': 'sha256:' + ('a' if i == 1 else 'b') * 64,
                                  'observations': {key: proof['versions'] for key in evidence.assigned(i, 2)
                                                   if key not in evidence.WITHOUT_OBSERVATION},
                                  'isolationNegatives': evidence.roster('isolation') if i == 1 else {},
                                  'negative': {key: workload[key] for key in evidence.assigned(i, 2) if workload[key]}}
                                 for i in (1, 2)]
                evidence.write(paths[0], first)
                evidence.write(paths[1], second)
                with self.assertRaises(ValueError):
                    evidence.combine(directory, str(output))
                self.assertFalse(output.exists())
                for offset, (resource, claims) in enumerate(steps.items()):
                    for order, (step, answer) in enumerate(claims.items(), 1):
                        answer['sequence'] = offset * len(arm.STEPS) + order
                    if '/providers/' not in resource:
                        claims['listed']['sequence'] = claims['read']['sequence']
                wrong_versions = {**base['inputs'], 'versions': {'core': '1.0.0', 'collection': '4.3.0'}}
                paths[1].unlink()
                for left, right in ((first, None), ({**first, 'proof': None}, second),
                                    (first, {**second, 'negative': {}}), (first, {**second, 'cleanup': 'failed'}),
                                    ({**first, 'proof': {**proof, 'steps': {}}}, second),
                                    (first, {**second, 'inputs': wrong_versions}),
                                    ({**first, 'isolationNegatives': {'unknown': 1}}, second),
                                    ({**first, 'negative': {'collection-missing': 2}}, second)):
                    evidence.write(paths[0], left)
                    if right is not None:
                        evidence.write(paths[1], right)
                    with self.assertRaises((OSError, ValueError, TypeError)):
                        evidence.combine(directory, str(output))
                    self.assertFalse(output.exists())
                for observations in ({}, {**second['observations'], next(iter(second['observations'])): wrong_versions['versions']}):
                    evidence.write(paths[0], first)
                    evidence.write(paths[1], {**second, 'observations': observations})
                    with self.assertRaises(ValueError):
                        evidence.combine(directory, str(output))
                    self.assertFalse(output.exists())
                evidence.write(paths[0], {**first, 'proof': {**proof, 'extra': {'raw': 'SECRET_SENTINEL'}}})
                evidence.write(paths[1], second)
                evidence.combine(directory, str(output))
            self.assertNotIn('SECRET_SENTINEL', output.read_text())
            self.assertEqual(evidence.load(output)['negativeCount'], len(workload) + len(evidence.roster('isolation')) - 1)


class Verdict(unittest.TestCase):
    """refused() has to look at what ended the command, not at what it printed on the way."""

    def refused(self, output, expected='EXPECTED', status=1):
        script = 'source "$0/negatives.sh"; refused case "$1" bash -c \'printf "%s\\n" "$1"; exit "$2"\' - "$2" "$3"'
        return subprocess.run(['bash', '-c', script, os.path.dirname(os.path.abspath(__file__)), expected, output, str(status)],
                              capture_output=True).returncode == 0

    def test_unrelated_message_cannot_use_the_expected_identifier(self):
        self.assertFalse(self.refused('ERROR: unrelated EXPECTED'))

    def test_failed_fault_setup_never_runs_the_workload(self):
        script = '''
source "$1/negatives.sh"
run=test
labels=()
client_limits=()
GSC_EMULATOR_IMAGE=emulator
fault=$2
fake_ready=$3
seq() { echo 1; }
sleep() { :; }
same_image() { [ "$2" = emulator ]; }
docker() {
  case "$*" in
    *'/grader/v1/faults'*) return "$fault";;
    *'/_globalstack/health'*) return "$fake_ready";;
    *'test-faulty'*) echo EXPECTED; return 1;;
    *) return 0;;
  esac
}
refused fault EXPECTED failed_provisioning client
'''
        for fault, ready in (('0', '0'), ('1', '0'), ('124', '0'), ('0', '1')):
            answer = subprocess.run(['bash', '-ec', script, '-', str(Path(__file__).resolve().parent), fault, ready],
                                    capture_output=True)
            self.assertEqual(answer.returncode == 0, fault == ready == '0')

    def test_wrong_exit_class(self):
        for status in (0, 124, 125, 126, 127, 137, 143):
            with self.subTest(status=status):
                self.assertFalse(self.refused('EXPECTED', status=status))

    def test_the_last_failure_counts(self):
        self.assertTrue(self.refused('EXPECTED'))
        self.assertTrue(self.refused('ERROR: EXPECTED\n[notice] a newer pip', expected='ERROR: EXPECTED'))
        self.assertTrue(self.refused('ERROR: packages\n    Expected 123', expected='regex:ERROR: packages\n    Expected [0-9]+'))
        for output in ('EXPECTED\n...ignoring', 'EXPECTED\nERROR! unrelated',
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
        ran = [line for shard in ('1/2', '2/2') for line in self.run_shard(shard).stdout.splitlines() if line.startswith('Passed ')]
        self.assertEqual(sorted(ran), [f'Passed {c}' for c in 'abcde'])

    def test_scheduler_separates_evidence_from_diagnostics(self):
        with tempfile.TemporaryDirectory() as directory:
            script = '''
source "$1/negatives.sh"
work=$2
produce() { head -c 600000 /dev/zero >"$work/record"; }
together produce evidence
settle
'''
            result = subprocess.run(['bash', '-ec', script, '-', str(Path(__file__).resolve().parent), directory],
                                    capture_output=True)
            self.assertEqual(result.returncode, 0, result.stdout)
            self.assertEqual(Path(directory, 'record').stat().st_size, 600000)
            noisy = script.replace('head -c 600000 /dev/zero >"$work/record"', 'head -c 600000 /dev/zero')
            result = subprocess.run(['bash', '-ec', noisy, '-', str(Path(__file__).resolve().parent), str(Path(directory, "noisy"))],
                                    capture_output=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(Path(directory, 'noisy/results/0.log').stat().st_size, 262145)

    def test_worker_ignoring_term_is_reaped(self):
        with tempfile.TemporaryDirectory() as directory:
            script = '''
source "$1/isolation.sh"
source "$1/negatives.sh"
work=$2
set -m
stuck() {
  trap '' TERM
  : >"$work/ready"
  while :; do sleep 1; done
}
together stuck stuck
while [ ! -e "$work/ready" ]; do sleep 0.01; done
cancel_workers
! kill -0 "${workers[0]}" 2>/dev/null
ps -eo pgid=,stat= | awk -v group="${workers[0]}" '$1 == group && $2 !~ /^Z/ { live = 1 } END { exit live }'
'''
            result = subprocess.run(['bash', '-ec', script, '-', str(Path(__file__).resolve().parent), directory],
                                    capture_output=True, timeout=8)
            self.assertEqual(result.returncode, 0, result.stderr)

    def test_a_wrong_shard_fails(self):
        for shard in ('3/2', '0/2', '1', '1/0'):
            with self.subTest(shard=shard):
                self.assertNotEqual(self.run_shard(shard).returncode, 0)


if __name__ == '__main__':
    unittest.main()
