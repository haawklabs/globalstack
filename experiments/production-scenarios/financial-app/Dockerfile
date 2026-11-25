FROM node:22-bookworm-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d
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
