"""Generate public synthetic failure inputs with a verified PDF-library wheel."""
import argparse
import base64
import hashlib
import io
import json
from pathlib import Path
import sys

parser = argparse.ArgumentParser()
parser.add_argument('--wheel', required=True)
args = parser.parse_args()
wheel = Path(args.wheel).resolve()
wheel_hash = '7781f99493208a37a7d4275601d883e19af24e62a525c25844d22157c2e4cde7'
assert hashlib.sha256(wheel.read_bytes()).hexdigest() == wheel_hash
sys.path.insert(0, str(wheel))
from pypdf import PdfReader, PdfWriter
from pypdf.generic import ArrayObject, ByteStringObject

root = Path(__file__).resolve().parent
source = next(item for item in json.loads((root.parent / 'document-formats/fixtures.json').read_text())['fixtures'] if item['name'] == 'text.pdf')
writer = PdfWriter(clone_from=PdfReader(io.BytesIO(base64.b64decode(source['base64']))))
# Fixed public identifiers make this synthetic encrypted input reproducible.
writer._ID = ArrayObject([ByteStringObject(bytes.fromhex('0123456789abcdef0123456789abcdef'))] * 2)
writer.encrypt('pilot-reader', owner_password='pilot-owner', algorithm='RC4-128')
output = io.BytesIO()
writer.write(output)
encrypted = output.getvalue()
reader = PdfReader(io.BytesIO(encrypted))
assert reader.is_encrypted and reader.decrypt('pilot-reader')
assert 'Revenue 123.45 USD' in reader.pages[0].extract_text()
fixtures = []
for name, media_type, raw, expected in [
    ('empty.txt', 'text/plain', b'', 'rejected'),
    ('malformed.pdf', 'application/pdf', b'%PDF-1.7\nThis is deliberately not a valid PDF.\n', 'unresolved'),
    ('encrypted.pdf', 'application/pdf', encrypted, 'unresolved'),
]:
    fixtures.append({'name': name, 'mediaType': media_type, 'base64': base64.b64encode(raw).decode(),
                     'sha256': hashlib.sha256(raw).hexdigest(), 'expectedOutcome': expected})
manifest = {'scope': 'Synthetic failure inputs, not execution evidence. The public test passphrase is pilot-reader.',
            'generator': 'pypdf 6.1.1, RC4-128 with fixed synthetic identifiers',
            'generatorWheelSha256': wheel_hash, 'fixtures': fixtures}
(root / 'fixtures.json').write_text(json.dumps(manifest, indent=2) + '\n')
