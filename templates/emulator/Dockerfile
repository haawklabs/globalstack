FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214

LABEL org.opencontainers.image.title="GlobalStack Azure emulator"
LABEL org.opencontainers.image.description="An open source local cloud emulator, starting with Azure. It runs on your machine and is built for testing infrastructure code and evaluating AI agents, with role checks, fault injection and built-in grading."
LABEL org.opencontainers.image.source="https://github.com/haawklabs/globalstack"
LABEL org.opencontainers.image.licenses="Apache-2.0"
LABEL io.globalstack.owner="globalstack"
LABEL io.globalstack.product="azure-emulator"
LABEL io.globalstack.scope="platform-runtime"
LABEL io.globalstack.cloud="azure"

ENV NODE_ENV=production
ENV GLOBALSTACK_HOST=0.0.0.0
ENV GLOBALSTACK_ARM_HOST=0.0.0.0
ENV GLOBALSTACK_ARM_PORT=4770

RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/globalstack

COPY LICENSE NOTICE THIRD_PARTY_NOTICES.md ./
COPY package.json package-lock.json ./
COPY apps/emulator/package.json ./apps/emulator/
COPY packages/azure-control-plane/package.json ./packages/azure-control-plane/
COPY packages/azure-data-plane/package.json ./packages/azure-data-plane/
COPY packages/bundle-runtime/package.json ./packages/bundle-runtime/
COPY packages/conformance/package.json ./packages/conformance/
COPY packages/core/package.json ./packages/core/
COPY packages/differential/package.json ./packages/differential/
COPY packages/platform-registry/package.json ./packages/platform-registry/
COPY packages/workspace-utils/package.json ./packages/workspace-utils/

RUN npm ci --omit=dev \
    && npm cache clean --force \
    && install -d -o node -g node /var/lib/globalstack

COPY apps/emulator ./apps/emulator
COPY packages/core/src ./packages/core/src
COPY packages/azure-control-plane/src ./packages/azure-control-plane/src
COPY packages/azure-data-plane/src ./packages/azure-data-plane/src

USER node

EXPOSE 4770

HEALTHCHECK --interval=10s --timeout=5s --start-period=15s --retries=6 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.GLOBALSTACK_ARM_PORT||4770)+'/_globalstack/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "apps/emulator/server.mjs"]
