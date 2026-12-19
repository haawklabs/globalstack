# Port Reference

This page lists every `GLOBALSTACK_*_PORT` environment variable read across GlobalStack: the management API, data-plane listeners, optional TLS and grader interfaces, Compose templates, native deploy helpers, and platform runners.

For `Host`-header routing details and examples of changing ports with `globalstack start`, see [Endpoints](endpoints.md) and [Configuration](configuration.md). Setting an emulator port variable to `0` binds a free ephemeral port; `globalstack start --random-ports` does this for every unset emulator listener port.

## Port Settings

| Variable | Default | What listens there | Read by |
|---|---|---|---|
| `GLOBALSTACK_ARM_PORT` | `4770` | Azure Resource Manager (ARM) management API (HTTP) | `npm start`, `globalstack start`, `npm run hybrid:emulator`, container image (`templates/emulator/Dockerfile`) |
| `GLOBALSTACK_ARM_HOST_PORT` | `4770` | Host loopback port published to container port `4770` | Docker Compose (`templates/docker-compose.globalstack-azure.yml`) |
| `GLOBALSTACK_TLS_PORT` | off (`4771` when `--tls` or `--proxy` is passed) | Management API and data-plane HTTPS listener (and proxy when enabled) | `globalstack start`, `npm run hybrid:emulator`, container image, sandbox profile and smoke scripts |
| `GLOBALSTACK_GRADER_PORT` | off (unset) | Evaluation grader HTTP interface (requires `GLOBALSTACK_GRADER_TOKEN`; binds `GLOBALSTACK_GRADER_HOST`, default `127.0.0.1`) | `globalstack start`, `npm run hybrid:emulator`, container image, sandbox profile |
| `GLOBALSTACK_BLOB_PORT` | `10000` | Blob storage data-plane router | `globalstack start`, `npm run hybrid:emulator`, container image, platform runners (`arm-contract`, `bicep`) |
| `GLOBALSTACK_QUEUE_PORT` | `10001` | Queue storage data-plane router | `globalstack start`, `npm run hybrid:emulator`, container image, platform runners (`arm-contract`, `bicep`) |
| `GLOBALSTACK_TABLE_PORT` | `10002` | Table storage data-plane router | `globalstack start`, `npm run hybrid:emulator`, container image, platform runners (`arm-contract`, `bicep`) |
| `GLOBALSTACK_KEY_VAULT_PORT` | `10003` | Key Vault data-plane router | `globalstack start`, `npm run hybrid:emulator`, container image, platform runners (`arm-contract`) |
| `GLOBALSTACK_EDGE_PORT` | `10004` | Front Door and CDN data-plane router | `globalstack start`, `npm run hybrid:emulator`, container image, platform runners (`arm-contract`) |
| `GLOBALSTACK_KUBERNETES_PORT` | `10005` | AKS Kubernetes API router | `globalstack start`, `npm run hybrid:emulator`, container image, platform runners (`arm-contract`) |
| `GLOBALSTACK_SEARCH_PORT` | `10006` | AI Search data-plane router | `globalstack start`, `npm run hybrid:emulator`, container image |
| `GLOBALSTACK_API_MANAGEMENT_PORT` | `10007` | API Management gateway router | `globalstack start`, `npm run hybrid:emulator`, container image |
| `GLOBALSTACK_COGNITIVE_PORT` | `10008` | Azure OpenAI and Cognitive Services router | `globalstack start`, `npm run hybrid:emulator`, container image |
| `GLOBALSTACK_PORTAL_PORT` | `10010` | Local web portal | `globalstack start`, `npm run hybrid:emulator`, container image |
| `GLOBALSTACK_APP_INSIGHTS_PORT` | `10011` | Application Insights and Log Analytics router | `globalstack start`, `npm run hybrid:emulator`, container image |
| `GLOBALSTACK_ENTRA_PORT` | `10012` | Entra ID authority router | `globalstack start`, `npm run hybrid:emulator`, container image |
| `GLOBALSTACK_GRAPH_PORT` | `10013` | Microsoft Graph API router | `globalstack start`, `npm run hybrid:emulator`, container image |
| `GLOBALSTACK_STATIC_WEB_APPS_PORT` | `10014` | Static Web Apps router | `globalstack start`, `npm run hybrid:emulator`, container image |
| `GLOBALSTACK_IOTHUB_PORT` | `10015` | IoT Hub HTTP API router | `globalstack start`, `npm run hybrid:emulator`, container image |
| `GLOBALSTACK_IMDS_PORT` | `10016` | Instance Metadata Service (IMDS) router | `globalstack start`, `npm run hybrid:emulator`, container image |
| `GLOBALSTACK_DATABRICKS_PORT` | `10017` | Databricks workspace API router | `globalstack start`, `npm run hybrid:emulator`, container image |
| `GLOBALSTACK_CONTAINER_APPS_PORT` | `10018` | Container Apps HTTP ingress router (opened only when `GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1`) | `globalstack start`, `npm run hybrid:emulator`, container image |
| `GLOBALSTACK_EVENT_GRID_PORT` | `6010` | Event Grid publish router | `globalstack start`, `npm run hybrid:emulator`, container image, platform runners (`arm-contract`, `bicep`) |
| `GLOBALSTACK_FUNCTIONS_PORT` | `7071` | Functions and App Service router | `globalstack start`, `npm run hybrid:emulator`, container image, platform runners (`arm-contract`, `bicep`) |
| `GLOBALSTACK_COSMOS_PORT` | `8081` | Cosmos DB SQL API router (opened only when `GLOBALSTACK_COSMOS_POSTGRES_URL` is set) | `globalstack start`, `npm run hybrid:emulator`, container image |
| `GLOBALSTACK_APP_CONFIGURATION_PORT` | `8483` | App Configuration data-plane router | `globalstack start`, `npm run hybrid:emulator`, container image, platform runners (`arm-contract`, `bicep`) |
| `GLOBALSTACK_IOTHUB_MQTT_PORT` | `8883` (`off` disables it) | IoT Hub MQTT over TLS listener | `globalstack start`, `npm run hybrid:emulator`, container image |
| `GLOBALSTACK_AMQPS_PORT` | `5671` (`off` disables it) | Service Bus and Event Hubs AMQP over TLS router (opened only when messaging emulators and HTTPS listener are enabled) | `globalstack start`, `npm run hybrid:emulator`, container image |
| `GLOBALSTACK_SERVICEBUS_HTTP_PORT` | `5300` | Official Azure Service Bus emulator HTTP management endpoint | Official emulator Compose (`packages/azure-data-plane/src/official-emulator-compose.mjs`), Service Bus E2E (`npm run e2e:service-bus`) |
| `GLOBALSTACK_NATIVE_CLI_PORT` | `4772` | Temporary ARM server port used by the native Bicep CLI deploy helper | Native deploy helper (`packages/bundle-runtime/src/native-deploy-bicep-cli.mjs`) |
| `GLOBALSTACK_NATIVE_HCL_PORT` | `4773` (Terraform) / `4775` (OpenTofu) | Temporary ARM server port used by the native HCL CLI deploy helper | Native deploy helper (`packages/bundle-runtime/src/native-deploy-hcl-cli.mjs`) |
| `GLOBALSTACK_NATIVE_HCL_HTTPS_PORT` | `4771` | Local HTTPS proxy port configured for native HCL runner stages (exported as `PLATFORM_NATIVE_PROXY_PORT`) | Platform runners (`templates/runner/stages/arm-contract/common.sh`) |
| `GLOBALSTACK_NATIVE_PROXY_PORT` | Overwritten by `common.sh` from `GLOBALSTACK_NATIVE_HCL_HTTPS_PORT` (`4771`) | Internal HTTPS proxy listener port for native HCL runner requests (setting it directly has no effect; set `GLOBALSTACK_NATIVE_HCL_HTTPS_PORT` instead) | Platform runners (`templates/runner/stages/arm-contract/common.sh`) |
| `GLOBALSTACK_TRANSPARENT_HTTPS_PORT` | `443` | Transparent HTTPS proxy port for Azure data-plane hostnames in runner containers (exported as `PLATFORM_TRANSPARENT_PROXY_PORT`) | Platform runners (`templates/runner/stages/arm-contract/common.sh`) |
| `GLOBALSTACK_TRANSPARENT_PROXY_PORT` | Overwritten by `common.sh` from `GLOBALSTACK_TRANSPARENT_HTTPS_PORT` (`443`) | Internal transparent HTTPS proxy listener port forwarding to data-plane routers (setting it directly has no effect; set `GLOBALSTACK_TRANSPARENT_HTTPS_PORT` instead) | Platform runners (`templates/runner/stages/arm-contract/common.sh`) |
