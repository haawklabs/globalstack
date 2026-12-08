FROM node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY calculation.mjs cosmos-audit-client.mjs ./
COPY rag/agents.mjs rag/chunking.mjs rag/clients.mjs rag/diagnostics.mjs rag/http.mjs rag/pipeline.mjs ./rag/
COPY app/auth.mjs app/blob-store.mjs app/main.mjs app/server.mjs app/probe.mjs ./app/
ENV NODE_ENV=production PORT=8080
USER node
EXPOSE 8080
CMD ["node", "app/main.mjs"]
