FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214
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
