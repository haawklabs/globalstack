FROM mcr.microsoft.com/azure-functions/node:4-node22@sha256:6329bec044c109940eb45298e0315163670492be7492eef58908c6d43d958b58
WORKDIR /home/site/wwwroot
COPY package.json ./
RUN npm install --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY functions.mjs host.json ./
ENV AzureWebJobsScriptRoot=/home/site/wwwroot \
    AzureFunctionsJobHost__Logging__Console__IsEnabled=true \
    FUNCTIONS_WORKER_RUNTIME=node
