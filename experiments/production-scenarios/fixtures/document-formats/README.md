# Document extraction inputs

These four synthetic files contain the fixed text `Revenue 123.45 USD`. They are
test inputs, not execution evidence. The PDF contains a text layer; the scanned
PDF contains only an image and must exercise OCR. The DOCX is a minimal package
with content types, relationships and document XML. Physical page numbers are
not asserted for DOCX.

The commands below use the frozen scanner image, built locally from
`document-app/scanner/Dockerfile.frozen` on top of the pilot scanner image
(`SCANNER_BASE_IMAGE`) with the ClamAV database files placed next to it; they are
not redistributed here. Byte-identical output depends on
that pinned toolchain.

```sh
FORMAT_FIXTURE_IMAGE=ghcr.io/haawklabs/globalstack/document-scanner:frozen-20261107
FORMAT_FIXTURE_IMAGE_ID=$(docker image inspect "$FORMAT_FIXTURE_IMAGE" --format '{{.Id}}')
docker run --rm --network none --read-only --memory 256m --cpus 1 \
  --pids-limit 64 --tmpfs /tmp:rw,size=67108864 \
  -v "$PWD/experiments/production-scenarios/fixtures/document-formats:/fixtures:ro" \
  --entrypoint python "$FORMAT_FIXTURE_IMAGE_ID" /fixtures/generate.py \
  --generator-image-config-id "$FORMAT_FIXTURE_IMAGE_ID" > /tmp/document-format-fixtures.json
cmp experiments/production-scenarios/fixtures/document-formats/fixtures.json /tmp/document-format-fixtures.json
```

`generate-inflight.py` builds two additional scheduling workloads from these
same synthetic inputs: a 20-page image-only PDF and a one-page text PDF. Run it
with the fixture directory mounted as above. Its JSON labels the inputs as
workloads, not ordering evidence. A recorded run must independently observe
older source bytes being read, a newer revision committing while the older
workflow remains unfinished, and the older workflow reaching the stale-write
guard. A slower input alone establishes none of those conditions. Preserve
insufficient-overlap outcomes; do not silently retry until an ordering passes.

## Latency workload inputs

`latency-fixtures.json` contains 24 distinct synthetic documents: six TXT, six
text PDFs, six DOCX files and six image-only PDFs. Each has an original version
and a different update version in the same format. The extra update bytes are
revisions of those 24 documents, not an additional 24-document benchmark. Every
revision has its own SHA-256 and expected text. The loader verifies all 48 byte
sequences before returning them. These small, single-page inputs measure the
registered pilot workload; they do not represent large-document performance.

`generate-latency.py` regenerates the corpus in the frozen scanner environment:

```sh
FORMAT_FIXTURE_IMAGE=ghcr.io/haawklabs/globalstack/document-scanner:frozen-20261107
FORMAT_FIXTURE_IMAGE_ID=$(docker image inspect "$FORMAT_FIXTURE_IMAGE" --format '{{.Id}}')
docker run --rm --network none --read-only --memory 256m --cpus 1 \
  --pids-limit 64 --tmpfs /tmp:rw,size=67108864 -e XDG_CACHE_HOME=/tmp/cache \
  -v "$PWD/experiments/production-scenarios/fixtures/document-formats:/fixtures:ro" \
  --entrypoint python "$FORMAT_FIXTURE_IMAGE_ID" /fixtures/generate-latency.py \
  --generator-image-config-id "$FORMAT_FIXTURE_IMAGE_ID" > /tmp/document-latency-fixtures.json
cmp experiments/production-scenarios/fixtures/document-formats/latency-fixtures.json /tmp/document-latency-fixtures.json
```

The following input qualification invokes the actual scanner image's extraction
code, verifies every expected text and extraction method, and checks the six-per-
format allocation. It does not run the malware engines, provision a deployment
or establish any latency result:

```sh
docker run --rm --network none --read-only --memory 512m --cpus 1 \
  --pids-limit 64 --tmpfs /tmp:rw,size=134217728 -e PYTHONPATH=/app \
  -v "$PWD/experiments/production-scenarios/fixtures/document-formats/latency-fixtures.json:/manifest.json:ro" \
  -v "$PWD/experiments/production-scenarios/fixtures/document-formats/qualify-latency.py:/qualify.py:ro" \
  --entrypoint python "$FORMAT_FIXTURE_IMAGE_ID" /qualify.py
```

Live performance qualification still requires three recorded batches on both
targets, the registered concurrency and query counts, original BlobCreated
publication times, preserved failures and timeouts, and verified teardown. Input
qualification alone cannot promote the latency assertion.

Both combined runners enable the observer explicitly with
`LOCAL_DOCUMENT_LATENCY=true` or `PAIRED_DOCUMENT_LATENCY=true`. It runs after the
healthy baseline using the same public upload, query, update and delete routes.
It records three 24-document batches, source-bound BlobCreated receipts, matching
extraction provenance and engine evidence, 100 measured queries per batch after
warmup, all same-format updates, and public plus direct-index deletion checks.
Queries use each document's distinct synthetic content word and must return the
expected source and revision. A batch's failures stay in its original denominator.
Failed or unattempted queries have unbounded duration for the nearest-rank p95.

Query durations use a monotonic clock. Event visibility uses the validated
provider event timestamp and the observer's UTC clock; reversed clock ordering
fails validation. Update and deletion targets use the earlier public mutation
start as a conservative bound. Initial deployment, readiness and baseline timing
are retained outside the warmed samples. They do not establish isolated cold-
start latency. This is a bounded pilot performance test, not a production-load
or enterprise-throughput claim.
