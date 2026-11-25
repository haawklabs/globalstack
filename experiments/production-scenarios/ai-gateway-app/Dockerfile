FROM node:22-bookworm-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d
WORKDIR /app
COPY package.json ./
COPY data/eval-set.json ./data/
COPY app/http-client.mjs app/jwt.mjs app/stub.mjs app/main.mjs app/probe.mjs ./app/
ENV NODE_ENV=production PORT=8080
USER node
EXPOSE 8080
CMD ["node", "app/main.mjs"]
