FROM node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c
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
