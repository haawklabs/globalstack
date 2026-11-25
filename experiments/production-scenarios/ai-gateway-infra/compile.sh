#!/bin/sh
# Compiles every template offline with the pinned runner's Bicep binary into compiled/.
# (az bicep build in the runner needs a writable HOME and then downloads the latest Bicep, which is not pinned.)
set -eu
cd "$(dirname "$0")"
mkdir -p compiled
for name in foundation main probe-job models-local; do
  docker run --rm --network none -v "$PWD":/w:ro --entrypoint /root/.azure/bin/bicep globalstack/validation-runner:cli-pinned \
    build "/w/$name.bicep" --stdout > "compiled/$name.json"
done
