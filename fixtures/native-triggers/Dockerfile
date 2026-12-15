ARG BASE
FROM ${BASE}
COPY . /home/site/wwwroot/
ENV AzureWebJobsScriptRoot=/home/site/wwwroot AzureFunctionsJobHost__Logging__Console__IsEnabled=true FUNCTIONS_WORKER_RUNTIME=node
