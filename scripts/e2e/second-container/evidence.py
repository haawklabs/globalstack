"""Collect the bounded proof and verify that all scheduled checks were recorded."""
import hashlib
import json
import os
import re
import sys
from pathlib import Path
from tempfile import NamedTemporaryFile

import arm


def load(path):
    with path.open('rb') as stream:
        data = stream.read(65537)
    if len(data) > 65536:
        raise ValueError
    return json.loads(data)


def write(path, data):
    encoded = json.dumps(data, indent=2) + '\n'
    if len(encoded.encode()) > 65536:
        raise ValueError
    with NamedTemporaryFile(mode='w', dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        try:
            stream.write(encoded)
            stream.close()
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


HERE = Path(__file__).parent


def roster(group):
    result = {}
    seen = set()
    for row in (HERE / 'cases.txt').read_text().splitlines():
        section, case, status = row.split()
        if case in seen:
            raise ValueError
        seen.add(case)
        if section == group:
            result[case] = int(status)
    return result


def expected_inputs():
    lock = load(HERE / 'clients.lock.json')
    return {
        'commit': os.environ['GITHUB_SHA'],
        'clientImage': lock['images']['ansible'],
        'lock': {name: hashlib.sha256((HERE / name).read_bytes()).hexdigest()
                 for name in ('clients.lock.json', 'ansible-requirements.txt')},
        'versions': {
            'core': re.search(r'^ansible-core==(\S+)', (HERE / 'ansible-requirements.txt').read_text(), re.M)[1],
            'collection': lock['collection']['version'],
        },
    }


def refusals(path):
    with path.open() as stream:
        contents = stream.read(8193)
    if len(contents) > 8192:
        raise ValueError
    result = {}
    for row in contents.splitlines():
        match = re.fullmatch(r'([12])\t([a-z0-9-]{1,120})', row)
        if not match or match[2] in result:
            raise ValueError
        result[match[2]] = int(match[1])
    return result


def assigned(index, total):
    return list(roster('workload'))[index - 1::total]


# These cases stop before version validation or do not use the Ansible workload.
WITHOUT_OBSERVATION = {'positive', 'provisioning', 'collection-missing', 'collection-checksum',
                       'package-checksum', 'lock-incomplete', 'collection-version', 'core-version'}


def shard(work, number, scheduled, count, output):
    folder = Path(work)
    index, total = map(int, number.split('/'))
    workload = roster('workload')
    cases = assigned(index, total)
    if len(cases) != int(count) or int(scheduled) != len(workload):
        raise ValueError
    negative = {}
    observations = {}
    for result, case in enumerate(cases):
        if (folder / f'results/{result}.passed').read_text() != f'{case}\n':
            raise ValueError
        if case != 'positive':
            answer = refusals(folder / f'results/{result}.refusals')
            if answer != {case: workload[case]}:
                raise ValueError
            negative.update(answer)
            if case not in WITHOUT_OBSERVATION:
                observations[case] = load(folder / f'results/{result}.versions')
    isolation = refusals(folder / 'isolation.refusals') if index == 1 else {}
    if isolation != (roster('isolation') if index == 1 else {}):
        raise ValueError
    proof = load(folder / 'positive.json') if index == 1 else None
    inputs = expected_inputs()
    image, revision, client_id = (folder / 'emulator').read_text().split()
    if revision != inputs['commit']:
        raise ValueError
    item = {'index': index, 'total': total, 'negative': negative, 'inputs': inputs, 'image': image,
            'isolationNegatives': isolation, 'proof': proof, 'observations': observations, 'clientId': client_id, 'cleanup': 'passed'}
    write(Path(output), checked_shard(item, index, inputs))


def checked_shard(item, index, inputs):
    workload = roster('workload')
    expected = {case: workload[case] for case in assigned(index, 2) if case != 'positive'}
    isolation = roster('isolation') if index == 1 else {}
    if (type(item['index']) is not int or item['index'] != index
            or type(item['total']) is not int or item['total'] != 2 or item['cleanup'] != 'passed'
            or item['inputs'] != inputs or item['negative'] != expected
            or any(type(status) is not int for results in (item['negative'], item['isolationNegatives'])
                   for status in results.values()) or item['isolationNegatives'] != isolation
            or not re.fullmatch(r'[a-f0-9]{40}', inputs['commit'])
            or any(not re.fullmatch(r'sha256:[a-f0-9]{64}', item[key]) for key in ('image', 'clientId'))):
        raise ValueError
    observations = {case: inputs['versions'] for case in expected if case not in WITHOUT_OBSERVATION}
    if item.get('observations') != observations:
        raise ValueError
    proof = item['proof']
    if index == 1:
        proof = checked_proof(proof, inputs, item['image'], item['clientId'])
    elif proof is not None:
        raise ValueError
    return {'index': index, 'total': 2, 'negative': expected, 'inputs': inputs, 'image': item['image'],
            'isolationNegatives': isolation, 'proof': proof, 'observations': observations, 'clientId': item['clientId'], 'cleanup': 'passed'}


def checked_proof(proof, inputs, image, client_id):
    resources = sorted(arm.scenario(HERE / 'clients.lock.json'))
    if (not isinstance(proof, dict) or proof['commit'] != inputs['commit'] or proof['image'] != image
            or proof['clientId'] != client_id or not re.fullmatch(r'[a-f0-9]{64}', proof['sealHead']) or proof['versions'] != inputs['versions']
            or (proof['cleanup'], proof['isolation'], proof['finalState']) != ('passed', 'passed', 'empty')
            or proof['resources'] != resources or set(proof['steps']) != set(resources)):
        raise ValueError
    seen = set()
    claims = {}
    for resource in resources:
        steps = proof['steps'][resource]
        if list(steps) != list(arm.STEPS):
            raise ValueError
        claims[resource] = {}
        previous = 0
        for step, answer in steps.items():
            sequence, status = answer['sequence'], answer['status']
            if type(sequence) is not int or type(status) is not int or not (
                    status == 409 if step == 'refused' else 200 <= status < 300 or
                    step in ('start', 'list') and status == 404):
                raise ValueError
            if '/providers/' not in resource and step == 'listed':
                if claims[resource]['read'] != {'sequence': sequence, 'status': status}:
                    raise ValueError
            elif sequence <= previous or sequence in seen:
                raise ValueError
            previous = sequence
            seen.add(sequence)
            claims[resource][step] = {'sequence': sequence, 'status': status}
    return {'image': image, 'clientId': client_id, 'commit': inputs['commit'], 'versions': inputs['versions'], 'sealHead': proof['sealHead'],
            'cleanup': 'passed', 'isolation': 'passed', 'finalState': 'empty', 'resources': resources, 'steps': claims}


def combine(folder, output):
    inputs = expected_inputs()
    commit = inputs['commit']
    root = Path(folder)
    shards = [checked_shard(load(root / f'ansible-shard-{i}' / 'shard.json'), i, inputs) for i in (1, 2)]
    if shards[0]['clientId'] != shards[1]['clientId']:
        raise ValueError
    proof = shards[0]['proof']
    resources = proof['resources']
    workload = roster('workload')
    isolation = roster('isolation')
    cases = [{'case': case, 'status': status} for case, status in {**workload, **isolation}.items() if status]
    result = {key: proof[key] for key in ('image', 'clientId', 'sealHead', 'cleanup', 'isolation', 'finalState', 'resources', 'steps')}
    write(Path(output), {**result, **inputs, 'shardImages': [item['image'] for item in shards],
                         'negativeVersions': {case: versions for item in shards for case, versions in item['observations'].items()},
                         'negativeCount': len(cases), 'negativeChecks': cases})
    with Path(os.environ['GITHUB_STEP_SUMMARY']).open('a') as summary:
        summary.write(f"Ansible {proof['versions']['core']} with the Azure collection {proof['versions']['collection']}\n\n")
        summary.write(f"Commit {commit}\n\nImage {proof['image']}\n\nSeal {proof['sealHead']}\n\n")
        summary.write(f"Isolation and cleanup passed. The sealed inventory was empty. {len(cases)} negative checks passed.\n\n")
        for resource in sorted(resources):
            summary.write(f'- {resource}\n')
            for step, answer in proof['steps'][resource].items():
                summary.write(f"  - {step} received {answer['status']} at sequence {answer['sequence']}.\n")


if __name__ == '__main__':
    try:
        {'shard': shard, 'combine': combine}[sys.argv[1]](*sys.argv[2:])
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        sys.exit('rehearsal: missing or invalid evidence')
