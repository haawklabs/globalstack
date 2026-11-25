"""Build bounded ordering workloads from the existing synthetic PDF fixtures."""

import base64
import hashlib
import json
from pathlib import Path
import re
from pdf_builder import pdf, stream

root = Path(__file__).parent
manifest = json.loads((root / 'fixtures.json').read_text())
fixture = next(item for item in manifest['fixtures'] if item['name'] == 'scan.pdf')
original = base64.b64decode(fixture['base64'])
assert hashlib.sha256(original).hexdigest() == fixture['sha256']
xref = int(re.search(rb'startxref\n([0-9]+)\n%%EOF', original)[1])
entries = original[xref:].splitlines()
assert entries[0] == b'xref' and entries[1] == b'0 6'
offsets = [int(line.split()[0]) for line in entries[2:8]]
image_object = original[offsets[4]:offsets[5]]
assert image_object.startswith(b'4 0 obj\n') and image_object.endswith(b'\nendobj\n')
image = image_object[len(b'4 0 obj\n'):-len(b'\nendobj\n')]
page_ids = [3] + list(range(6, 25))
page = b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im1 4 0 R >> >> /Contents 5 0 R >>'
objects = [b'<< /Type /Catalog /Pages 2 0 R >>',
           b'<< /Type /Pages /Kids [' + b' '.join(f'{value} 0 R'.encode() for value in page_ids) + b'] /Count 20 >>',
           page, image, stream(b'q 612 0 0 792 0 0 cm /Im1 Do Q')] + [page] * 19
older = pdf(objects)
newer = pdf([b'<< /Type /Catalog /Pages 2 0 R >>', b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
             b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
             b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
             stream(b'BT /F1 24 Tf 50 700 Td (New Revision Five Three) Tj ET')])
fixtures = []
for name, content, text, pages in [('older.pdf', older, fixture['expectedText'], 20),
                                    ('newer.pdf', newer, 'New Revision Five Three', 1)]:
    assert 0 < len(content) <= 10 * 1024 * 1024
    fixtures.append({'name': name, 'mediaType': 'application/pdf', 'base64': base64.b64encode(content).decode(),
                     'sha256': hashlib.sha256(content).hexdigest(), 'expectedText': text, 'pages': pages})
print(json.dumps({'scope': 'Synthetic scheduling workloads, not execution or ordering evidence',
                  'attemptPolicy': 'One attempt per target per recorded run; preserve insufficient-overlap outcomes',
                  'sourceFixtureSha256': fixture['sha256'], 'fixtures': fixtures}, indent=2))
