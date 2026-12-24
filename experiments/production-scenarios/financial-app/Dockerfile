FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214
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
