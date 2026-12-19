FROM mcr.microsoft.com/azure-functions/node:4-node22@sha256:a1c70141a33b87448ac5ccc665272d612a84bd5225e4e04bfbd5593503fc2c87
WORKDIR /home/site/wwwroot
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY functions.mjs host.json ./
ENV AzureWebJobsScriptRoot=/home/site/wwwroot \
    AzureFunctionsJobHost__Logging__Console__IsEnabled=true \
    FUNCTIONS_WORKER_RUNTIME=node
