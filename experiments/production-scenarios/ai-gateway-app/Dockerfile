FROM node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c
WORKDIR /app
COPY package.json ./
COPY data/eval-set.json ./data/
COPY app/http-client.mjs app/jwt.mjs app/stub.mjs app/main.mjs app/probe.mjs ./app/
ENV NODE_ENV=production PORT=8080
USER node
EXPOSE 8080
CMD ["node", "app/main.mjs"]
