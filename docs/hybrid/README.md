# GlobalStack Azure Hybrid Coverage

This coverage file is generated from the GlobalStack Tier 1 and Tier 2 capability registry.
It intentionally separates local implementation, official emulator backing, contract tests, and real Azure validation.

## Claim Policy

No service is considered fully supported unless implemented, contractTested, cloudValidated, and knownGaps is empty.

Unknown Azure resource types and incomplete ARM requests must fail closed rather than returning fabricated success.

## Official Emulator Options

| Emulator | Covers | Image / Runtime | Notes |
|---|---|---|---|
| Azurite | blob-storage, queue-storage, table-storage | mcr.microsoft.com/azure-storage/azurite:3.38.0@sha256:c26024d62bf4a5b88a40968afd217234c00e1fc9a4790dc6105d1ca7979f6eec | Official Microsoft storage emulator for Blob, Queue, and Table data planes. |
| Azure Cosmos DB Emulator | cosmos-nosql | mcr.microsoft.com/cosmosdb/linux/azure-cosmos-emulator:vnext-EN20261123@sha256:84c17aaea89478e4bad9a6136ef3980952c4e19d482d82306c8d756127082c37 | Official local Cosmos DB development emulator. Use for data-plane app tests, not production parity claims. |
| Azure Service Bus Emulator | service-bus-queues, service-bus-topics | mcr.microsoft.com/azure-messaging/servicebus-emulator:2.0.1@sha256:5a96d893b245031740f7d46e0fe5ff282d24b78c4b7d761dd57590f3f010a9b3 | Official container emulator. Requires a SQL Server sidecar and static config for entities. |
| Azure Event Hubs Emulator | event-hubs | mcr.microsoft.com/azure-messaging/eventhubs-emulator:2.2.1@sha256:be413f0d59541621879e6d197d73f64f3b3ac5fa45861641fdc1430252b8b44b | Official container emulator. Use for streaming/Kafka/AMQP scenarios, not Event Grid parity. |
| Azure Functions Core Tools | azure-functions-runtime | local tool | Official local Functions runtime. GlobalStack models Function App resources and wires local settings. |
| Azure App Configuration Emulator | app-configuration | mcr.microsoft.com/azure-app-configuration/app-configuration-emulator:1.0.2@sha256:013e660d70658e6d6429d74cc13c187c282c15fbb822cbfa4d14cbf05fc522ff | Official local emulator for key/value and feature configuration workflows. |
| Azure SignalR Local Emulator | signalr-serverless | local tool | Official dotnet tool for serverless SignalR scenarios only. |
| Local PostgreSQL | postgresql-data-plane | pgvector/pgvector:0.8.7-pg16@sha256:484e838076e04939d27d3e176e91c86eea96236126023be8d3059761122e579f | Not an Azure emulator. Used behind an Azure Database for PostgreSQL control-plane facade. |
| Local MySQL | mysql-data-plane | mysql:8.4.13@sha256:dda33f32f0a2dce4cdbf3ffc3ea4db2a99d8f3fa4f22ad41986995f5b9fa46e5 | Not an Azure emulator. Used behind an Azure Database for MySQL control-plane facade. |
| Local Redis | redis-data-plane | redis:7.4.12-alpine@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe | Not an Azure emulator. Used behind an Azure Cache for Redis control-plane facade. |
| Local File Share | azure-files-data-plane | local tool | Not an Azure emulator. Used for Azure Files metadata and POSIX-like local file persistence only. |
| Local Analytics Store | synapse-redshift-analogue-data-plane | local tool | Not an Azure emulator. Used for lightweight warehouse metadata and future DuckDB/PostgreSQL-backed query smoke tests. |
| Local OCI Registry | container-registry-data-plane | registry:2.8.3@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373 | Not an Azure emulator. Used behind an Azure Container Registry metadata facade. |

## Tier 1 Capabilities

| Capability | AWS Analogue | Azure Equivalent | Implementation Kind | Cloud Validated | Known Gaps |
|---|---|---|---|---|---|
| blob-storage | S3 | Azure Blob Storage / Storage Account | official-emulator-backed-local | no | 3 |
| azure-functions | Lambda | Azure Functions / Function Apps | official-emulator-backed-local | no | 5 |
| api-management | API Gateway | Azure API Management | facade-plus-local-runtime | no | 2 |
| identity-rbac | IAM/STS | Microsoft Entra ID, Azure RBAC, Managed Identity | facade-plus-local-runtime | no | 3 |
| key-vault-secrets | Secrets Manager | Key Vault secrets | facade-plus-local-runtime | no | 2 |
| key-vault-keys | KMS | Key Vault keys / Managed HSM | facade-plus-local-runtime | no | 1 |
| postgresql-flexible-server | RDS PostgreSQL | Azure Database for PostgreSQL Flexible Server | facade-plus-local-runtime | no | 3 |
| cosmos-nosql-table | DynamoDB | Cosmos DB for NoSQL / Table Storage | official-emulator-backed-local | no | 2 |
| service-bus-topics | SNS | Service Bus topics / Event Grid topics | official-emulator-backed-local | no | 2 |
| event-grid | EventBridge | Event Grid | facade-plus-local-runtime | no | 4 |
| container-registry | ECR | Azure Container Registry | facade-plus-local-runtime | no | 1 |
| aks-metadata | EKS | Azure Kubernetes Service | facade-plus-local-runtime | no | 2 |
| monitor-logs | CloudWatch Logs | Log Analytics / Application Insights / Azure Monitor Logs | facade-plus-local-runtime | no | 1 |
| monitor-metrics-alerts | CloudWatch Metrics/Alarms | Azure Monitor metrics and alerts | facade-plus-local-runtime | no | 1 |
| virtual-network | VPC | Virtual Network / Private Endpoint / Private DNS | facade-plus-local-runtime | no | 2 |

## Tier 2 Capabilities

| Capability | AWS Analogue | Azure Equivalent | Implementation Kind | Cloud Validated | Known Gaps |
|---|---|---|---|---|---|
| controlled-sql-egress | NAT Gateway | Azure NAT Gateway | facade-plus-local-runtime | no | 4 |
| mysql-flexible-server | RDS MySQL | Azure Database for MySQL Flexible Server | facade-plus-local-runtime | no | 2 |
| queue-storage | SQS | Azure Queue Storage / Service Bus queues | official-emulator-backed-local | no | 2 |
| redis-cache | ElastiCache Redis | Azure Cache for Redis | facade-plus-local-runtime | no | 2 |
| logic-workflows | Step Functions | Azure Logic Apps / Durable Functions | facade-plus-local-runtime | no | 2 |
| dns-zones | Route 53 | Azure DNS / Private DNS Zones | facade-plus-local-runtime | no | 2 |
| load-balancing | ALB/NLB | Azure Application Gateway / Load Balancer | facade-plus-local-runtime | no | 3 |
| front-door-cdn | CloudFront | Azure Front Door / Azure CDN | facade-plus-local-runtime | no | 2 |
| waf-policy | WAF | Azure Web Application Firewall policy | facade-plus-local-runtime | no | 2 |
| activity-log-audit | CloudTrail | Azure Activity Log / Diagnostic Settings | facade-plus-local-runtime | no | 2 |
| azure-files | EFS | Azure Files / Azure NetApp Files | facade-plus-local-runtime | no | 2 |
| event-hubs-streams | Kinesis Data Streams | Azure Event Hubs | official-emulator-backed-local | no | 2 |
| synapse-warehouse | Redshift | Azure Synapse Analytics dedicated SQL pool | facade-plus-local-runtime | no | 2 |
| app-configuration-parameters | SSM Parameter Store | Azure App Configuration / Key Vault configuration values | official-emulator-backed-local | no | 2 |
| database-migration-service | DMS | Azure Database Migration Service | facade-plus-local-runtime | no | 2 |
| service-discovery | Service Discovery / Cloud Map | Azure Private DNS / Container Apps service discovery | facade-plus-local-runtime | no | 3 |

## Real Azure Capture Rule

Any unclear validation, default, error, async, auth, or side-effect behavior must be captured from a disposable real Azure resource before it can be marked `cloudValidated`.
