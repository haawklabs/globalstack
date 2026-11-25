FROM node:22-bookworm-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d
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
