#!/usr/bin/env bash
# Run from a committed checkout with a trusted, preloaded Linux Node image
# and a dedicated npm cache populated for this lockfile and target platform.
set -euo pipefail
: "${GLOBALSTACK_OFFLINE_IMAGE:?set a preloaded Node image}"
: "${GLOBALSTACK_OFFLINE_CACHE:?set the absolute npm cache path}"
test -d "$GLOBALSTACK_OFFLINE_CACHE/_cacache"
git archive HEAD | docker run --rm -i --pull=never --network none --cap-drop ALL \
  --security-opt no-new-privileges --user 1000:1000 \
  --mount "type=bind,src=$GLOBALSTACK_OFFLINE_CACHE/_cacache,dst=/seed,readonly" \
  --entrypoint sh "$GLOBALSTACK_OFFLINE_IMAGE" -ec '
    cd /tmp
    mkdir source cache
    cp -r /seed cache/_cacache
    cd source
    tar -xf -
    npm ci --offline --cache /tmp/cache --no-audit --no-fund
    node --test packages/conformance/src/arm-deployment-validation.test.mjs
  '

