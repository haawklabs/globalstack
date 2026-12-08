#!/bin/sh
# Compiles every template offline with the pinned Bicep image into compiled/.
# Build the image once: docker build -t ghcr.io/haawklabs/globalstack/bicep:0.48.1 ../tools/bicep
set -eu
cd "$(dirname "$0")"
mkdir -p compiled
for name in foundation main probe-job models-local; do
  docker run --rm --network none -v "$PWD":/w:ro ghcr.io/haawklabs/globalstack/bicep:0.48.1 \
    build "/w/$name.bicep" --stdout > "compiled/$name.json"
done
