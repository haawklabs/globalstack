FROM mcr.microsoft.com/azure-functions/node:4-node22@sha256:0935c6156fa43bad8ffc6f29804cddf225af11b8cf8b373b4f48be56d6172c19
WORKDIR /home/site/wwwroot
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY functions.mjs host.json ./
ENV AzureWebJobsScriptRoot=/home/site/wwwroot \
    AzureFunctionsJobHost__Logging__Console__IsEnabled=true \
    FUNCTIONS_WORKER_RUNTIME=node
