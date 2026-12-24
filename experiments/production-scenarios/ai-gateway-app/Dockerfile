FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214
WORKDIR /app
COPY package.json ./
COPY data/eval-set.json ./data/
COPY app/http-client.mjs app/jwt.mjs app/stub.mjs app/main.mjs app/probe.mjs ./app/
ENV NODE_ENV=production PORT=8080
USER node
EXPOSE 8080
CMD ["node", "app/main.mjs"]
