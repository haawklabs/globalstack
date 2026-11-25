"""Generate a fixed 24-document corpus and same-format update revisions."""

import argparse
import base64
import hashlib
import io
import json
from pathlib import Path
import re
import subprocess
import tempfile
import zipfile
import zlib
from pdf_builder import pdf, stream

parser = argparse.ArgumentParser()
parser.add_argument('--generator-image-config-id', required=True)
image_id = parser.parse_args().generator_image_config_id
assert re.fullmatch(r'sha256:[a-f0-9]{64}', image_id)
words = [
    'albatross', 'cinnamon', 'dandelion', 'evergreen', 'fireplace', 'grapefruit',
    'harbour', 'jasmine', 'kangaroo', 'lavender', 'mountain', 'nectarine',
    'orchard', 'penguin', 'quartz', 'rosemary', 'sunflower', 'tangerine',
    'umbrella', 'volcano', 'waterfall', 'xylophone', 'yesterday', 'zebra',
]


def text_pdf(text):
    assert re.fullmatch(r'[A-Za-z0-9 .]+', text)
    return pdf([
        b'<< /Type /Catalog /Pages 2 0 R >>',
        b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
        b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        stream(b'BT /F1 16 Tf 40 700 Td (' + text.encode() + b') Tj ET'),
    ])


def image_pdf(document):
    with tempfile.TemporaryDirectory() as directory:
        source, raster = Path(directory) / 'source.pdf', Path(directory) / 'raster'
        source.write_bytes(document)
        subprocess.run(['pdftoppm', '-singlefile', '-scale-to', '1600', str(source), str(raster)],
                       check=True, timeout=30, stdout=subprocess.DEVNULL)
        with Path(str(raster) + '.ppm').open('rb') as image:
            assert image.readline().strip() == b'P6'
            width, height = map(int, image.readline().split())
            assert image.readline().strip() == b'255'
            pixels = image.read()
        assert len(pixels) == width * height * 3
        return pdf([
            b'<< /Type /Catalog /Pages 2 0 R >>',
            b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
            b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im1 4 0 R >> >> /Contents 5 0 R >>',
            stream(zlib.compress(pixels), f'/Type /XObject /Subtype /Image /Width {width} /Height {height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode'.encode()),
            stream(b'q 612 0 0 792 0 0 cm /Im1 Do Q'),
        ])


def docx(text):
    package = io.BytesIO()
    with zipfile.ZipFile(package, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
        for name, xml in {
            '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
            '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
            'word/document.xml': '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>' + text + '</w:t></w:r></w:p></w:body></w:document>',
        }.items():
            item = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            item.compress_type = zipfile.ZIP_DEFLATED
            archive.writestr(item, xml)
    return package.getvalue()


formats = [
    ('txt', 'text/plain', 'utf8', 1),
    ('pdf', 'application/pdf', 'pdf_text', 1),
    ('docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx_xml', None),
    ('scan', 'application/pdf', 'tesseract_eng', 1),
]
fixtures = []
for index, word in enumerate(words):
    extension, media_type, method, page = formats[index // 6]
    revisions = []
    for revision, amount in [('original', 123), ('updated', 789)]:
        text = f'Revenue {word} {amount}.45 USD {revision}'
        content = text.encode() if extension == 'txt' else docx(text) if extension == 'docx' else text_pdf(text)
        if extension == 'scan':
            content = image_pdf(content)
        assert 0 < len(content) <= 10 * 1024 ** 2
        revisions.append({'revision': revision, 'base64': base64.b64encode(content).decode(),
                          'sha256': hashlib.sha256(content).hexdigest(), 'expectedText': text})
    fixtures.append({'index': index, 'word': word, 'name': f'{word}.{"pdf" if extension == "scan" else extension}',
                     'format': extension, 'mediaType': media_type, 'expectedMethod': method,
                     'expectedPage': page, 'revisions': revisions})
assert len({revision['sha256'] for fixture in fixtures for revision in fixture['revisions']}) == 48
print(json.dumps({'scope': 'Synthetic performance inputs, not execution or latency evidence',
                  'generatorImageConfigId': image_id, 'fixtures': fixtures}, indent=2))
