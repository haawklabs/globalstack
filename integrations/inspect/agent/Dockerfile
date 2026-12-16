ARG BASE_IMAGE=python:3.12-bookworm
FROM ${BASE_IMAGE}

LABEL org.opencontainers.image.title="GlobalStack Inspect agent sandbox"
LABEL org.opencontainers.image.source="https://github.com/haawklabs/globalstack"
LABEL org.opencontainers.image.licenses="Apache-2.0"

RUN useradd --uid 1000 --create-home --shell /bin/bash agent \
    && install -d -o agent -g agent /workspace

USER agent
WORKDIR /workspace

CMD ["sleep", "infinity"]
