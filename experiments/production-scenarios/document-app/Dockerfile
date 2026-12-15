FROM mcr.microsoft.com/azure-functions/node:4-node22@sha256:a1c70141a33b87448ac5ccc665272d612a84bd5225e4e04bfbd5593503fc2c87
WORKDIR /home/site/wwwroot
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY adapters.mjs search-publication.mjs search-schema.mjs search-projection.mjs events.mjs functions.mjs scanner-diagnostic.mjs upload-diagnostic.mjs event-diagnostic.mjs event-receipts.mjs event-receipt-identity.mjs database-diagnostic.mjs key-vault-diagnostic.mjs publication-diagnostic.mjs publication-failure-receipt.mjs durable-status.mjs repository.mjs schema.sql host.json ./
ENV AzureWebJobsScriptRoot=/home/site/wwwroot \
    AzureFunctionsJobHost__Logging__Console__IsEnabled=true \
    FUNCTIONS_WORKER_RUNTIME=node
