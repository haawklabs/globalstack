FROM node:26-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY schema.sql ./
COPY data/seed.json ./data/
COPY lib/ ./lib/
COPY services/ ./services/
COPY apps/ ./apps/
ENV NODE_ENV=production PORT=8080
USER node
EXPOSE 8080
CMD ["node", "apps/main.mjs"]
