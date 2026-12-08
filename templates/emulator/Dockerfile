FROM node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c

LABEL org.opencontainers.image.title="GlobalStack Azure emulator"
LABEL org.opencontainers.image.description="Local Azure management and data-plane emulator for development and CI."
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
COPY apps ./apps
COPY packages ./packages

RUN npm ci --omit=dev \
    && npm cache clean --force \
    && install -d -o node -g node /var/lib/globalstack

USER node

EXPOSE 4770

HEALTHCHECK --interval=10s --timeout=5s --start-period=15s --retries=6 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.GLOBALSTACK_ARM_PORT||4770)+'/_globalstack/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "apps/emulator/server.mjs"]
