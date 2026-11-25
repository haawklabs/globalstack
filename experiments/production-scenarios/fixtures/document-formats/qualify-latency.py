import base64
import hashlib
import json
from pathlib import Path
import tempfile
from worker import extract

manifest = json.loads(Path('/manifest.json').read_text())
assert len(manifest['fixtures']) == 24
counts, checks = {}, []
for fixture in manifest['fixtures']:
    counts[fixture['format']] = counts.get(fixture['format'], 0) + 1
    for revision in fixture['revisions']:
        content = base64.b64decode(revision['base64'], validate=True)
        assert hashlib.sha256(content).hexdigest() == revision['sha256']
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'input'
            path.write_bytes(content)
            pages = extract(path, fixture['mediaType'], Path(directory))
            text = '\n'.join(item['text'] for item in pages)
            assert text == revision['expectedText'], (fixture['name'], revision['revision'], text)
            assert any(item['method'] == fixture['expectedMethod'] and item['page'] == fixture['expectedPage'] for item in pages)
            checks.append({'name': fixture['name'], 'revision': revision['revision'], 'sha256': revision['sha256'], 'method': fixture['expectedMethod'], 'expectedTextObserved': True})
assert counts == {'txt': 6, 'pdf': 6, 'docx': 6, 'scan': 6}
print(json.dumps({'scope': 'Input extraction qualification only, not live deployment, malware-engine, throughput or latency evidence', 'generatorImageConfigId': manifest['generatorImageConfigId'], 'checks': checks, 'succeeded': True}, indent=2))
