"""Generate synthetic extraction fixtures inside the frozen scanner image."""

import base64
import argparse
import hashlib
import io
import json
from pathlib import Path
import subprocess
import tempfile
import zipfile
import zlib
import re
from pdf_builder import pdf, stream

parser = argparse.ArgumentParser()
parser.add_argument('--generator-image-config-id', required=True)
image_id = parser.parse_args().generator_image_config_id
assert re.fullmatch(r'sha256:[a-f0-9]{64}', image_id)




text = "Revenue 123.45 USD"
document = pdf([
    b"<< /Type /Catalog /Pages 2 0 R >>",
    b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    stream(b"BT /F1 24 Tf 50 700 Td (Revenue 123.45 USD) Tj ET"),
])
with tempfile.TemporaryDirectory() as directory:
    directory = Path(directory)
    source, raster = directory / "source.pdf", directory / "raster"
    source.write_bytes(document)
    subprocess.run(["pdftoppm", "-singlefile", "-scale-to", "1600", str(source), str(raster)], check=True, timeout=30)
    with Path(str(raster) + ".ppm").open("rb") as image:
        assert image.readline().strip() == b"P6"
        width, height = map(int, image.readline().split())
        assert image.readline().strip() == b"255"
        pixels = image.read()
    assert len(pixels) == width * height * 3
    scanned = pdf([
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im1 4 0 R >> >> /Contents 5 0 R >>",
        stream(zlib.compress(pixels), f"/Type /XObject /Subtype /Image /Width {width} /Height {height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode".encode()),
        stream(b"q 612 0 0 792 0 0 cm /Im1 Do Q"),
    ])

package = io.BytesIO()
with zipfile.ZipFile(package, "w", compression=zipfile.ZIP_DEFLATED) as archive:
    for name, xml in {
        "[Content_Types].xml": '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
        "_rels/.rels": '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
        "word/document.xml": '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Revenue 123.45 USD</w:t></w:r></w:p></w:body></w:document>',
    }.items():
        item = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
        item.compress_type = zipfile.ZIP_DEFLATED
        archive.writestr(item, xml)

fixtures = []
for name, media_type, content, method, page in [
    ("text.txt", "text/plain", text.encode(), "utf8", 1),
    ("text.pdf", "application/pdf", document, "pdf_text", 1),
    ("text.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", package.getvalue(), "docx_xml", None),
    ("scan.pdf", "application/pdf", scanned, "tesseract_eng", 1),
]:
    fixtures.append({"name": name, "mediaType": media_type, "base64": base64.b64encode(content).decode(),
                     "expectedText": text, "expectedMethod": method, "expectedPage": page,
                     "sha256": hashlib.sha256(content).hexdigest()})
print(json.dumps({"scope": "Synthetic input fixtures, not execution evidence", "fixtures": fixtures,
                  "generatorImageConfigId": image_id}, indent=2))
