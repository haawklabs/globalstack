FROM mcr.microsoft.com/azure-functions/node:4-node22@sha256:c9e713b1539caad9dc7c683ae5efc9f17ca453fce7a73eb9f161da12b78c978b
WORKDIR /home/site/wwwroot
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY adapters.mjs search-publication.mjs search-schema.mjs search-projection.mjs events.mjs functions.mjs scanner-diagnostic.mjs upload-diagnostic.mjs event-diagnostic.mjs event-receipts.mjs event-receipt-identity.mjs database-diagnostic.mjs key-vault-diagnostic.mjs publication-diagnostic.mjs publication-failure-receipt.mjs durable-status.mjs repository.mjs schema.sql host.json ./
ENV AzureWebJobsScriptRoot=/home/site/wwwroot \
    AzureFunctionsJobHost__Logging__Console__IsEnabled=true \
    FUNCTIONS_WORKER_RUNTIME=node
