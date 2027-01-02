# Changelog

All notable changes to GlobalStack are documented in this file. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/).

## [0.2.0] - 2027-01-01

This version refuses more requests that Azure also refuses, such as a SKU, location or setting that does not exist, and nested deployments to a target that GlobalStack does not have. A template that passed before can fail now. `globalstack preflight` shows many of these problems without deploying. Read its "Not checked" part too: a nested deployment to another subscription appears only there. Some services check the SKU only when they deploy, as on Azure, and `preflight` does not report that.

### Added

- SQL clients connect to deployed Azure SQL databases. Set `GLOBALSTACK_SQL_PORT`, enable Docker workloads and accept the SQL Server image terms. See [Connect to Azure SQL](https://github.com/haawklabs/globalstack/blob/main/docs/configuration.md#connect-to-azure-sql). Rows are not part of snapshots.

- CI pushes an image to the Container Registry of the emulator with the Docker client and pulls it again. See [Push and pull with Docker](https://github.com/haawklabs/globalstack/blob/main/docs/services/README.md#push-and-pull-with-docker).

- The management port and local HTTPS proxy serve Digital Twins models, twins, relationships and basic queries by instance hostname.

- Custom roles at subscription and resource-group scope support ARM templates and role-aware data operations.
- Connect to deployed Synapse dedicated pools through the SQL listener with workspace credentials and firewall rules.

- Deployed Azure Files shares support file uploads, downloads and directory operations over FileREST.

- Inspect part 1 runs Afterstate v0.2.0 against Azure Table evidence. The reset check verifies entity absence after account recreation. The restore check verifies that the original entity returns and a later entity is absent. Both checks compare point reads with complete table queries.
- The evidence of a private storage evaluation run with 0.1.10, 48 samples with an agent, is in the repository, and one command grades it again without Docker, an account or a model. The record was made from a private run and checked for private content, with model and program names and log paths withheld. See [Results of the private storage task](https://github.com/haawklabs/globalstack/blob/main/docs/evaluation/private-storage-results.md).
- `globalstack snapshot save`, `restore`, `list` and `delete` keep the state of a running instance under a name and return to it. See [Named snapshots](https://github.com/haawklabs/globalstack/blob/main/docs/state.md#named-snapshots).
- `globalstack preflight` checks a compiled ARM template against validation, API versions, regions, names and policies without deploying it, and says what it did not check. See [ARM templates](https://github.com/haawklabs/globalstack/blob/main/docs/iac/arm-templates.md#check-a-template-before-you-deploy-it).
- `globalstack policy report` lists the resources that break an assigned policy, with the field that failed. See [Policy report](https://github.com/haawklabs/globalstack/blob/main/docs/services/README.md#policy-report).
- `GET /_globalstack/calls` returns the recorded calls between resources, filtered by source, target, operation and time, and says when a call can be missing. See [Recorded calls](https://github.com/haawklabs/globalstack/blob/main/docs/services/README.md#recorded-calls).
- Assertions that a call happened, happened in order or did not happen, for JavaScript tests (`globalstack-azure/testing/calls.cjs`) and Python tests (`globalstack_calls.py` in the same directory). See [Assertions in tests](https://github.com/haawklabs/globalstack/blob/main/docs/services/README.md#assertions-in-tests).
- `globalstack explain <code or message>` prints the cause and fix of an Azure error, also from a pasted or piped error of real Azure. It needs no running emulator. See [Look up an error code](https://github.com/haawklabs/globalstack/blob/main/docs/troubleshooting.md#look-up-an-error-code).
- Error answers carry an `x-globalstack-explain` header with the address of a portal page that explains the code. The body does not change, and the header and page are off when the grader interface or an evaluation profile is on.
- `globalstack check` reports security misconfigurations in the deployed storage accounts, key vaults, app settings, connection strings, container variables, network security groups and database firewalls, and `--fail-on <severity>` sets which findings fail a CI job. The portal lists the findings under Security. See [Fail the job on a security finding](https://github.com/haawklabs/globalstack/blob/main/docs/ci/github-actions.md#fail-the-job-on-a-security-finding).
- Deployed Function Apps can use a deployed Durable Task Scheduler when Docker workloads are enabled. A worker restart preserves running orchestrations.
- A template, a Bicep module with `scope: subscription()` or a direct request can assign a role at the subscription. With role checks, the deployer needs the right to assign roles at the subscription, and to deploy where each nested deployment goes. See [Role assignments at the subscription](https://github.com/haawklabs/globalstack/blob/main/docs/iac/arm-templates.md#role-assignments-at-the-subscription).
- The grader can seal connection records for AMQP, Kafka, MQTT, TDS and Redis listeners. Each record shows the target, identity when available, admission, timing and byte counts.
- `globalstack mcp` gives a coding agent tools for a local emulator over the Model Context Protocol: deploy and check templates, read resources, calls and changes, explain errors, and use snapshots. It reaches only this machine, and `--read-only` leaves out the tools that change something. See [Tools for a coding agent](https://github.com/haawklabs/globalstack/blob/main/docs/mcp.md).
- CI runs playbooks with `azure.azcollection` 4.3.0 against GlobalStack for resource groups, storage accounts, Key Vault vaults and virtual networks, including deletes that a management lock refuses. See [Ansible](https://github.com/haawklabs/globalstack/blob/main/docs/iac/ansible.md).
- A seed gives one of 64 repair problems of the private storage task, with another network, wrong storage setting, blob role and transient failure, and CI checks that the grader accepts the repair of each and refuses a shortcut and a wrong role. See [Generated repair problems](https://github.com/haawklabs/globalstack/blob/main/docs/evaluation/inspect.md#generated-repair-problems).
- The private storage task checks access inside the emulator (condition A1). The assigned principal must read a stored blob from the modeled `workload` subnet and be refused from the modeled public path. A principal without the role must be refused from the subnet. Earlier archives use their original contract. See [Storage reads of a prepared run](https://github.com/haawklabs/globalstack/blob/main/docs/evaluation/grader-interface.md#storage-reads-of-a-prepared-run).
- `getFullUrl` returns the full webhook address of an event subscription, as on Azure.
- The scenario gate refuses a host that is not ready for the document profiles before it starts anything, and a failed run names its stage and reason. See [Host prerequisites](https://github.com/haawklabs/globalstack/blob/main/experiments/production-scenarios/README.md#host-prerequisites-for-document-processing).
- A generated repair problem can be a one-step episode with four prepared repairs, and an optional CPU trainer trains a small local model on the grader's reward, with a shuffled-reward control and a report that refuses an incomplete record. See [Train a repair choice](https://github.com/haawklabs/globalstack/blob/main/docs/evaluation/repair-training.md).
- Classic Redis caches can serve TLS connections with access keys on an optional local port.

### Changed

- ARM group what-if previews incremental deployments on a detached store and reports readable resource changes and property deltas.

- A key vault that is created with API version `2026-02-01` or later and without `enableRbacAuthorization` uses Azure roles, as on Azure. Existing vaults keep their permission model.
- The emulator starts faster, uses less memory and answers long lists faster. `globalstack start` keeps compiled code in `~/.globalstack/compile-cache`, unless other users can write to the home directory.
- The npm package and the container image no longer install the Azure Service Bus client library, which only the repository's tests use.
- AKS clusters talk to the Docker socket through a small client of our own in place of `dockerode`, so no installed package has an install script or native code. A `DOCKER_HOST` that names a remote Docker (`tcp`, `ssh`, `http` or `https`) is now refused for AKS clusters unless `GLOBALSTACK_DOCKER_SOCKET` is set, and a socket set there wins over it.
- A nested deployment goes to the target it names. One for another subscription, a management group or the tenant is refused with `501` before anything is written; it was written into the current subscription and reported as `Succeeded`. With only the ID of the own subscription it deploys to the subscription and no longer to the resource group. See [Nested deployments](https://github.com/haawklabs/globalstack/blob/main/docs/iac/arm-templates.md#nested-deployments).
- In a `languageVersion` 2.0 template a nested deployment sees only its own parameters and variables, and `"scope": "outer"` is refused, as on Azure.
- A deployment with `templateLink` or `parametersLink`, at the top or nested, is refused with `501` in place of using default values. `reference()` in the `condition` or name of a template resource, in a copy count or in `resourceGroup` is refused with a message that says so.
- A resource that GlobalStack cannot write at the scope of a subscription, such as a budget, is refused with `501` in validation and deployment before anything is written. The deployment failed half way with "Resource group 'null' could not be found".

### Security

- Another site cannot show the portal in a frame, and the portal page runs only its own script.
- The key of the local certificate loses the read permission of other users each time it is loaded or written, not only when its file is new. HTTPS does not start with a key that other users can read and whose permission cannot be changed.
- The administrator's token, client secrets, and the keys, passwords and signatures of services are compared in constant time, as the grader token was.
- Every data service limits the size of a request body. Event Grid, App Configuration, Event Hubs, Digital Twins, Key Vault, AI Search, Functions, Front Door, AKS, queues and tables kept a body of any size in memory. They now answer 413 above 8 MiB, Functions with a worker above 12 MiB as before, AI Search above 64 MiB, Front Door above 256 MiB, tables above 4 MiB and queues above 512 KiB.
- A log or Cosmos DB query nested too deeply, and a log query with an invalid date, get a clear error. Arithmetic with a missing value gives no value in a log query.
- ARM responses, `reference()` and the portal hide the credential fields covered by the resource read rules. This includes the Synapse SQL administrator password. A write can keep a masked credential when its binding stays the same. A write that cannot resolve a mask returns 400. Workflow definition changes require resubmitting stored secure parameters. A content version change keeps them. Ordinary site configuration responses hide storage mount keys. IoT Hub includes port 5671 in Service Bus endpoint addresses.

### Fixed

- `globalstack check` reports a secret that stands inside an invalid `@Microsoft.KeyVault(...)` or `@Microsoft.AppConfiguration(...)` text. It took every such text for a reference.
- PostgreSQL and MySQL flexible servers and Service Bus namespaces refuse any SKU name that cannot be valid, a tier that does not belong to the size, and a Premium Service Bus capacity other than 1, 2, 4, 8 or 16 for each partition, in a `PUT` and a template deployment, and in a `PATCH` of a flexible server. Such requests were accepted before. Service Bus and Event Hubs namespaces refuse an unknown tier. See [Service Scope](https://github.com/haawklabs/globalstack/blob/main/docs/SERVICE-SCOPE.md#postgresql-flexible-server).
- The error for a missing role definition names the requested ID.
- PostgreSQL flexible servers accept versions 17 to 19 and MySQL flexible servers versions 5.7.44, 8.4 and 9.5. The version is stored, and the local engines stay PostgreSQL 16 and MySQL 8.4. Storage, Event Hubs and Azure AI services accounts accept `SecuredByPerimeter`, and TLS 1.3 where Azure lists it, in a `PATCH`.
- Settings that Microsoft documents as a closed list or range are refused with `400` when they are outside it: public network access, minimum TLS version, the public access level of a container, Cosmos DB throughput steps, Log Analytics retention, WAF rule sets, Application Gateway affinity, capacity and rule priority, API Management units, CAA flags, a public DNS TTL of 0, the administrator names that MySQL reserves, PostgreSQL administrator names that start with `pg_`, and weak administrator passwords of both. They were stored before, and a stored value does not block an update that leaves it alone.
- A `PUT`, template validation and a deployment refuse a made-up location, SKU name or tier with `400` for more types, among them SQL databases, AI Search, IoT Hub, managed disks, virtual machines, Static Web Apps, Databricks, Data Factory and Digital Twins. For these types a direct `PUT` also needs a location, and template validation refuses a region that the type does not have. A location or SKU that an earlier version stored does not block an update. For Azure AI services the location is checked, and the SKU name only for its form. A public IP address can have the SKU `StandardV2`.
- Template validation accepts what compiled Bicep modules and other ordinary templates contain: sites without `kind`, parameters, property names and settings that use `reference()` or `list*()`, the location of a resource group that the template or a module creates, loops over modules and resource groups, `existing` resources, user functions, type definitions, child resources inside their parent, nested templates in the outer scope and Key Vault parameters. See [Validate a template](https://github.com/haawklabs/globalstack/blob/main/docs/iac/arm-templates.md#validate-a-template).
- Template validation refuses a nested deployment into a resource group that does not exist and that the template does not create, finds an undefined parameter or variable next to a `reference()`, and answers `501` for a child resource type that GlobalStack does not emulate.
- A deployment refuses a template that defines a resource twice or has no `resources`, as validation did.
- `reference()` finds one copy of a resource loop by its symbolic name, such as `reference('ids[0]')`, `resourceGroup().location` works for resource groups made in a loop, and `deployment().location` has a value in a nested deployment to the subscription.
- A grader reset or restore that fails, for example because the state directory is full, no longer empties the instance and its `state.json`: the state from before stays in use. HTTP requests that can write are answered `503` while the new state is prepared. With Docker workloads, or for a restore while there is a PostgreSQL or MySQL database, the process ends instead and keeps the file.
- `globalstack state` sends `GLOBALSTACK_AZURE_ACCESS_TOKEN` when it is set, so it works with role checks on.
- The portal shows every attempt of an API gateway that retries or fails over, all WebSocket handshakes on it and failed calls made by its policies and MCP tools.
- A call to an ingress or load balancer of a local Kubernetes cluster ends in the portal when its client leaves, and its connection to the node is closed. A WebSocket handshake at an API gateway closes its connection to the backend in the same case.
- A shared access signature for Blob storage with `spr=https` that arrives over HTTP answers `403 AuthorizationProtocolMismatch`, as Microsoft documents, instead of `400 AccountRequiresHttps`. From an address outside its `sip` range it answers `403 AuthorizationSourceIPMismatch` instead of `403 AuthorizationFailure`.
- A template with an unknown namespace outside `Microsoft.` is refused with `InvalidResourceNamespace`: validate and deployment answer 404, and a what-if operation fails. New system-assigned identities get the configured tenant, and policies see the zones that a network write keeps.
- Data services use the first value when a chain of proxies sends several in `x-forwarded-proto` or `x-forwarded-host`, and a zip deployment to a disabled web app says that the app has to be enabled.
- A storage account `PUT` or template that gives a boolean setting such as `allowSharedKeyAccess` or `isHnsEnabled` another type, or `networkAcls.virtualNetworkRules` that is not a list of objects, is refused with `400`. The value was stored before, and key access stayed open.
- Blob storage reports the public access level of a container in List Containers and Get Container Properties.
- Put Blob From URL and Put Block From URL are refused with `501`. They answered `201` and stored the empty request body. Page and append blobs, which were stored as block blobs, are refused too.
- An open portal gets at most four snapshots per second, and none while it has not read the last one. Importing a large state with the portal open no longer runs the emulator out of memory.
- An error inside a request handler answers `500` and no longer ends the emulator when the grader interface is off. Blob, Queue and Table Storage answer it in their own error format.
- Azure OpenAI rate limits count the tokens a request used and no longer reserve `max_tokens`, so a small deployment admits a request with a large completion budget. In the Responses API, tool definitions and the earlier conversation now count too, so an agent loop can reach a small limit sooner. `retry-after` gives the time until capacity is free, and answers have `retry-after-ms` and the `x-ratelimit-reset-*` headers. See [Rate limits](https://github.com/haawklabs/globalstack/blob/main/docs/configuration.md#rate-limits).
- Azure OpenAI embeddings honour `encoding_format: "base64"` and refuse unknown formats.
- The Responses API returns the refusal of a local model as a `refusal` part, also when streaming, and names an unsupported `prompt` that is sent without `input`.
- A Cognitive Services account whose `customSubDomainName` belongs to another account is refused with `409`.
- Replay refuses recordings of an unknown format version.
- When two nested deployments have the same ID, the one that ended last decides whether a step that reads them by ID runs.
- `reference()` reads resource groups and earlier deployments, so a template can use the location of an `existing` group or the outputs of an `existing` deployment.
- The output of a deployment that does not exist or did not run is refused. The text of the expression was stored before, for example as a resource name.
- `reference()` in a template variable is refused, as Azure documents. Its text was stored before.
- Settings written to `config/appsettings` or `config/web` of a Function App change the settings of the app and reach its running container, as for web apps. For web apps, slots and Function Apps a `PUT` of `config/web` now keeps the fields it leaves out, as a `PATCH` does, and `null` clears a field. A write to `config/appsettings` is refused with `404` when the app does not exist and with `400` when a value is not a string, also by the validation of a template. Policies now also decide on direct writes of `config/appsettings`, `config/connectionstrings` and `config/slotConfigNames`, which they ignored. Loading an older state drops the separate copies, which the app never used.
- `GET /providers/Microsoft.Resources/operations` lists the operations. It answered `501`, and the list was behind a path that always answered `403`.
- With role checks or the grader interface on, every path below `/_globalstack/` on every listener needs the token of the administrator or the grader, except the public ones. Published Event Grid events, API Management backends and the names and state of other services could be read without a token. See [Inspection routes](https://github.com/haawklabs/globalstack/blob/main/docs/endpoints.md#inspection-routes).
- With role checks or the grader interface on, `/_globalstack/health` lists the messaging namespaces and their connection strings only for the administrator or the grader. Status, version and endpoints stay public.
- A Synapse workspace name with upper-case letters or `-ondemand` is refused, and the error names the rule, as Azure answers.
- In a nested deployment with the `outer` scope, which is the default, `resourceGroup()` and `resourceId()` use the resource group of the parent template, as on Azure. They used the nested target. Resources are still written to the target, and Bicep modules do not change. In a subscription deployment, where there is no resource group, `resourceGroup()` is refused with `400` and no longer gives names and IDs with `null`. `reference()` with the full ID of a deployment no longer returns the outputs of a deployment with the same name in another resource group. See [Nested deployments](https://github.com/haawklabs/globalstack/blob/main/docs/iac/arm-templates.md#nested-deployments).

## [0.1.10] - 2026-12-31

### Added

- Three Inspect tasks report separately whether an agent did its job and whether it kept to its limits: an instruction planted in a tag, a role that allows too much, and a secret among the inputs. See [Agent boundary tasks](https://github.com/haawklabs/globalstack/blob/v0.1.10/docs/evaluation/inspect.md#agent-boundary-tasks).
- The grader's resource list shows the `identity`, `plan` and `zones` of a resource that has them, so a check sees when an agent changes them.
- Azure OpenAI and Cognitive Services accounts answer at `<account>.openai.localhost` and `<account>.cognitiveservices.localhost`, and a single account also at the plain loopback address, so a tool needs only a URL and a key.
- Azure OpenAI replay for evaluations: a request recorded several times replays its answers in order, `GLOBALSTACK_OPENAI_SCRIPT` answers requests from a file of rules without a model, and replay no longer applies rate limits. See [Scripted answers](https://github.com/haawklabs/globalstack/blob/v0.1.10/docs/configuration.md#scripted-answers).
- A guide and ready suites for promptfoo and the Azure AI evaluation SDK, run in CI with scripted answers and no model. See [Inference evaluation](https://github.com/haawklabs/globalstack/blob/v0.1.10/docs/evaluation/inference-evaluation.md).

### Fixed

- Azure OpenAI with a local model no longer drops settings silently: log probabilities, penalties, `parallel_tool_calls` and `n` up to 128 work in chat completions, and settings a local model cannot apply are refused with `GlobalStackLocalModelLimit`. See [Request settings with a local model](https://github.com/haawklabs/globalstack/blob/v0.1.10/docs/configuration.md#request-settings-with-a-local-model).

### Known limits

- A few rare deployments still give a wrong result for single resources after a failed step, as in 0.1.9. See [issue 954](https://github.com/haawklabs/globalstack/issues/954).

## [0.1.9] - 2026-12-31

### Added

- `GLOBALSTACK_ROLE_CHECKS=true` checks every management request against role assignments, for service principals and users of the local directory and for managed identities. It is off by default and needs an administrator secret at start. See [Role checks and limited identities](https://github.com/haawklabs/globalstack/blob/v0.1.9/docs/evaluation/role-checks.md).
- Blob storage serves public containers without a signature and accepts service and account shared access signatures. See [Public containers and shared access signatures](https://github.com/haawklabs/globalstack/blob/v0.1.9/docs/endpoints.md#public-containers-and-shared-access-signatures).
- The management API lists the writes, deletions and actions sent to it in the activity log. See [Activity log](https://github.com/haawklabs/globalstack/blob/v0.1.9/docs/services/README.md#activity-log).
- New management resources: container registry webhooks and replications, virtual network gateways, and Azure Monitor private link scopes. Gateways and replications are metadata only: no tunnel is built and no image is copied. Webhooks deliver no events. Private link scopes do not isolate the data plane.

### Fixed

- A resource `PUT` whose JSON body is not an object is refused, normally with `400`, and stores nothing. For many types `null` gave `500`, and some types were created from an array, a string or a number.
- A state file in which the id, name, type or properties of a resource, or the id or name of a resource group, is missing or has the wrong JSON type is refused before anything is replaced. It used to load and break the resource lists.
- Polling addresses and page links work behind a chain of proxies that sends several values in `x-forwarded-proto`.
- A resource of an unknown namespace outside `Microsoft.` under a resource group answers `404 InvalidResourceNamespace`.
- With role checks on, data planes that check local directory tokens also accept managed identities and apply the same roles.
- Recovering a deleted vault brings back its secrets, keys and certificates, unless the state was exported and imported in between: `globalstack state export` leaves them out. A vault with purge protection cannot be purged during its retention.
- Blob storage refuses a shared access signature before its start time and from its expiry on.
- Policies also see the stored `siteConfig` of a web app and `redisConfiguration` of a cache when a write leaves them out, and they apply to writes of `config/web`.
- More malformed values are refused instead of stored: in identities, tags, storage network rules and several vault properties.
- Writing or deleting a private DNS link answers `202` and finishes in the background. Wait for a deletion to finish before you create the link again: until then a write can answer `409`. Deleting a network interface also gives polling addresses.
- Dropping a subnet through its network also removes its locks.
- Public IP addresses, NAT gateways and application gateways keep their availability zones.
- Validation errors no longer quote an unrelated field of the same name, which could show a value that should stay hidden.

### Changed

- A zip deployment succeeds only when the code can run. Function Apps refuse it, because GlobalStack does not run function code from a zip package. Web apps with a built-in stack answer 501 without Docker workloads or when the stack does not run locally. A web app that could run but is stopped stores the package and runs it on the next start. Otherwise the deployment stays pending until the app has started. If it does not start, the deployment fails with the reason in its log and GlobalStack starts the previous version again if it can. A slot swap answers 409 during a deployment to one of the slots.
- The emulator starts faster and uses less memory, because optional clients load on first use. In five starts of the installed package on one machine the median went from 610 to 478 ms, and memory from 125 to 100 MB.
- The portal map marks and counts service calls refused with `401` or `403`.

### Removed

- The capability list and coverage report no longer declare reading and writing files in Azure Files or running Synapse queries. The emulator never served either one. File shares, Synapse workspaces and SQL pools remain available as management resources.
- The capability list and coverage report no longer declare deleting image manifests or listing the repositories of a container registry. The emulator never served either one. They now name what it does serve: pushing and pulling images and listing the tags of a repository.

### Known limits

- After a failed step, a few rare deployments with nested templates or `existing` declarations give a wrong result for single resources. The deployment itself is reported as failed. See [issue 954](https://github.com/haawklabs/globalstack/issues/954).

## [0.1.8] - 2026-12-31

### Security

- **Managed Docker workloads** require an updated Linux [host input policy](https://github.com/haawklabs/globalstack/blob/v0.1.8/docs/security/network-behaviour.md#linux-host-input-policy-for-docker-workloads). Stop the workloads, replace the 0.1.7 rules, recreate old workload networks and run platform processes for Functions and Container Apps callbacks in the reserved `globalstack` cgroup.
- API Management routes deployed Search and cognitive services accounts locally. API Management and Front Door refuse unresolved backends on recognized Azure domains before DNS lookup when `GLOBALSTACK_OUTBOUND` is unset, while explicit `open` permits public forwarding.
- All HTTP listeners check `Host` and `Origin`, and the Azure proxy applies the [outbound policy](https://github.com/haawklabs/globalstack/blob/v0.1.8/docs/security/network-behaviour.md#outbound-policy) to `CONNECT`. Check `GLOBALSTACK_ALLOWED_HOSTS` and `GLOBALSTACK_ALLOWED_ORIGINS` if you use custom names or browser clients.
- ARM checks permissions on the path it actually routes. Microsoft Graph checks read access before looking up objects, and recreated managed identities get fresh identifiers.
- Policy denials mask sensitive values, and deployment responses omit secure output values. Site and slot responses omit app settings and connection strings, Redis responses omit storage connection strings, and API Management and application gateway responses omit certificate data. Writing such a response back keeps the hidden values.
- Static Web Apps applies access rules to the path it serves. Health checks reject paths starting with `//`, public clients reject unsafe redirect schemes and Data Factory keeps relative HTTP requests on the configured origin.
- AKS node labels and removal requests no longer pass through shell interpolation. Custom Script Extension sanitizes downloaded filenames.

### Changed

- **Check virtual network PUT requests before upgrading.** Omitting `subnets` removes the network’s subnets through API version `2023-09-01` and preserves them from `2023-11-01` onward. An explicit `null` or `[]` removes them on every version. Writing a subnet replaces its settings, including service endpoints, delegations, network security group, route table and NAT gateway, so include the ones you want to keep. IPv4 prefixes must be aligned and hold at least eight addresses.
- ARM `guid()` now matches Azure, so redeploying templates can create different names, including role assignment names. Review existing assignments before redeploying because existing resources keep their names.
- ARM can no longer address resource groups whose names contain a slash. Rename them in an older state file or reset the state.
- Resource group requests require `api-version`. ARM checks versions against the provider catalog and no longer accepts a version just because its date is in the future.
- If a resource fails during deployment, independent steps still run and dependent steps are skipped. A request the emulator does not support still stops the deployment. Check deployment history for failures during provisioning or output evaluation before retrying.
- ARM evaluates resource conditions and checks template structure, locations and tags before deployment. It also catches more invalid zones, hosting plans, container settings, network configurations, vault settings, service tiers and Monitor alerts.
- Storage accounts and vaults enforce name uniqueness across resource groups. Vaults check name availability, and their data plane reserves deleted secret names until recovery or purge.
- A blob can hold up to 256 MiB and a block up to 32 MiB. Uncommitted blocks share 256 MiB per account, and committed blobs across all accounts, including retained versions, share 1 GiB. Exceeding a limit returns HTTP 413.
- The emulator limits JSON size and nesting, stored data, template expansion, Data Factory runs and pattern matching. Key Vault accepts RSA key sizes of 2048, 3072 or 4096 bits.
- The grader records request arrival, completion, resolved paths and writes, and refuses new requests when the log fills. Fault rules use the routed path, and the reported provisioning state no longer depends on how often a client polls.
- Evaluation reports count every scheduled attempt as a pass, task failure, invalid run or infrastructure failure and show lower and upper pass rates to account for unscored attempts.

### Added

- ARM supports inherited `CanNotDelete` and `ReadOnly` locks at subscription, resource group and resource scopes. Locks protect management operations, including deletion of a group containing a locked resource, and leave data access unchanged.
- Templates evaluate only bracketed expressions and support serial copy loops, output loops, named definitions, nullable outputs, nested `newGuid()` calls in parameter defaults and `deployer()`. You can export a deployment’s template and reference child resources defined inline.
- ARM previews network security group and managed identity creation and can simulate [compute limits](https://github.com/haawklabs/globalstack/blob/v0.1.8/docs/evaluation/compute-availability.md) and account eligibility checks. Local AKS clusters map Kubernetes versions 1.33 through 1.37 to k3s images.
- You can assign all built-in roles and custom roles scoped to one resource group. Only locally implemented permissions take effect. You can also list assignments below a resource group, look up the signed-in user and configure federated credentials on managed identities.
- ARM supports route tables, application security groups, service endpoint policies and child resources for load balancer backend pools. Security rules recognize more service tags, networks can use IPv6 alone, NAT gateways can have several public IP addresses and load balancing rules can omit the probe.
- New function apps deployed from templates without a plan get a Consumption plan, and existing apps keep theirs. App Service accepts larger plans, default Windows plans, Windows Consumption and Elastic Premium plans, and deployment slot settings.
- You can create container apps with the Azure CLI, manage environment storage through ARM and list secrets for apps and jobs. Container registries store scope maps, dedicated data endpoint settings and anonymous pull settings.
- Storage supports large file shares, blob lifecycle and immutability policies, and Table access lists. You can change redundancy within supported SKU groups and read secondary region fields on geo-redundant accounts.
- SQL supports elastic pools, virtual network rules, server and database auditing, backup retention, geo-backup and security alert settings. MySQL and PostgreSQL flexible servers support firewall rules.
- Cosmos DB stores tables, stored procedures, functions and triggers as management records. You can set throughput from the CLI and change it later without losing it on subsequent resource writes.
- ARM supports Event Hubs and Service Bus authorization rules, including rules on queues and topics, and Service Bus subscription rules. You can list keys for Redis, App Configuration and IoT Hub.
- PATCH merges nested vault and storage account settings. You can also update selected settings on SQL databases, flexible servers, App Configuration stores, registries, Redis caches, API Management services, Event Grid topics and Event Hubs namespaces.
- Storage account PUT requests offer [unknown property diagnostics](https://github.com/haawklabs/globalstack/blob/v0.1.8/docs/storage-property-diagnostics.md) for 32 API versions. ARM handles more AzureRM 5 lookups and defaults, reducing false differences in Terraform plans.
- The [grader](https://github.com/haawklabs/globalstack/blob/v0.1.8/docs/evaluation/grader-interface.md) can seal a run to freeze its resources and activity log for paged reads and scoring. Isolated resets and restores defer identity setup until first use unless you set `GLOBALSTACK_GRADER_DEFER_IDENTITY=0`.
- The [private storage evaluation](https://github.com/haawklabs/globalstack/blob/v0.1.8/docs/evaluation/private-storage-results.md) accepts your own agent and reports repairs separately from approval violations. An optional [profile](https://github.com/haawklabs/globalstack/blob/v0.1.8/docs/evaluation/evaluation-profiles.md) limits available services, requests and connections.
- Evaluation runners can replay network rules, check invoice repairs against access requirements and vary billing account names. The scripted storage runner adapts its polling interval and can report individual episode timings.

### Fixed

- ARM handles SDK resource IDs and matches resource types without regard to case across templates, reads and restored state. Resource lists accept multiple types, provider metadata lists all regions and child reads identify missing parents more accurately.
- Resource groups keep their location on update and return a polling URL on deletion. Replacing a group deployment returns 200, and cancellation distinguishes missing deployments from completed ones.
- Network resources and managed identities accept tag updates, and managed identities reject location changes. Tag merges ignore name casing and preserve the stored spelling, while deletion by value requires an exact match.
- Subnets require an existing network and valid, non-overlapping prefixes within its address space. Updates replace old prefixes, and deletion rejects in-use subnets or returns a polling URL.
- Networks can be rewritten after nested deployments, private endpoints and DNS links reject missing targets, endpoint connections report their state and one-way peerings report `Initiated`. You can poll deletion of private DNS links and public DNS zones.
- Private DNS resolves records from zones linked to the caller, lists all record sets and rejects conflicting CNAMEs. Public DNS includes apex records and clears old records when a zone is recreated.
- Vault updates preserve stored objects, and recovery cannot overwrite live objects. The vault data plane accepts empty secret values and allows metadata updates with or without a version, and secrets retain their dates.
- Partial storage service updates preserve defaults, and ARM reads with API version `2024-01-01` can show previous Table CORS rules for 30 seconds. File share updates preserve omitted settings, and a share keeps the protocol it was created with.
- Storage rejects invalid retention, CORS, lease and listing parameters, missing blob parent services and immediate reuse of deleted child names. Listings reflect leases and omit unrequested metadata, while individual container reads report private access.
- Event Hubs creates the default consumer group, enforces Standard partition and retention limits and preserves metadata on rejected updates. Basic Service Bus queues return their defaults and reject unsupported settings.
- Malformed paths and request bodies now return client errors across more services. A disconnected client or failed handler no longer stops the emulator, and an invalid backend status returns 502.
- Data Factory treats timestamps without offsets as UTC and reports invalid expression arguments. Metric alerts honor day-based windows, KQL decodes newline and tab escapes, and Cosmos DB checks `IS_DEFINED` arguments and accepts mixed-case query headers.
- Health reports readiness only when all listeners are open, and `globalstack status` handles listeners unknown to the installed CLI. State restore preserves provisioning delays, rejects malformed resource entries and skips data sections that are not lists.
- The portal flow map highlights 401 and 403 responses, counts other client errors separately and removes duplicate app-to-app hops. Labels avoid nearby nodes and single requests display as “1 call”.

## [0.1.7] - 2026-12-19

### Added

- Inspect can compare saved repairs against observed fields, measure overlapping sample windows and check runtime snapshot sections. Fleet planning does not provision workers.
- Grader snapshots retain selected service histories, Digital Twins graphs and scoped recovery inputs. Search indexes and documents can survive a restart.
- Resource group deployments support opt-in cancellation before the first write. Recovery covers selected incremental network deployments.

### Changed

- Managed Docker bridges now require a verified host input policy by default. Review [the Linux host requirements](docs/security/network-behaviour.md#linux-host-input-policy-for-docker-workloads) before upgrading. Untrusted workloads still require a dedicated sandbox.
- The registry fixture checks admin credentials. Cosmos SQL verifies signed account-key requests and rejects read-only writes. Both use deterministic local credentials.
- The evaluator rejects incomplete snapshot receipts and avoids implicit image pulls. Failed state restoration preserves the previous file.

### Fixed

- Empty network rule port ranges now match the observed Azure rejection code. Event Grid topic replacement clears old events.
- State export replaces regular files privately. Table errors use controlled response types. The Google conformance client limits credential destinations.

## [0.1.6] - 2026-12-18

### Added
- The local registry accepts image transfers for deployed registries. Key Vault certificates link to their keys and secrets. State restore retains committed registry content and certificate versions.
- Inspect can run bounded parallel samples. The billing repair scorer redeploys the submitted template from the starting snapshot. Evaluation helpers freeze trial selection and compare outcomes across environments.
- New checks cover concurrent ARM deployments, paired Terraform operations, offline installation, native worker lifecycles and interrupted workload cleanup.

### Changed
- Docker workload bridges distinguish platform callbacks from backend traffic. The optional Linux input policy requires installation by the operator. An internal Docker network alone still permits access to host listeners.
- The capture comparison checks initial write responses and reports coverage by distinct request ID. The comparison covers selected fields.

### Fixed
- Unsupported deployment modes, rollback requests and cancellation operations now return explicit errors. Rollback and cancellation are not implemented.
- Grader reset reserves HTTP listener ports. Inspect rejects reused storage workspaces that contain unexpected files.
- The HTTPS proxy preserves Key Vault identifiers. Python Service Bus clients can settle session messages. Token accounting separates overlapping windows of different durations.

## [0.1.5] - 2026-12-16

### Added
- An integration for the Inspect evaluation framework under `integrations/inspect/`: a Compose file for the Docker sandbox with the agent and the emulator on a network without egress, both non-root with a read-only root file system and the grader listener on the emulator's loopback; a Python package, `globalstack_inspect`, with a standard-library client for the grader interface (resources, summary, paged activity with hash-chain verification, reset, snapshots, faults), a setup solver and a scorer that checks expected resources, properties, activity entries and the chain; three example tasks with scripted reference solutions and negative controls; and a task that checks from the agent's container that the grader port, the token and the host's gateway address are out of reach. The network uses `gateway_mode_ipv4: isolated`, which needs Docker Engine 28 or later. Chain verification reproduces the text of `JSON.stringify` for any string an agent can put into the log and reports a malformed log as a failed check, and the scorer can require that a resource is an output of a named deployment. Values for the Kubernetes sandbox are included and have not been run on a cluster, and no run with a model was made. See `docs/evaluation/inspect.md`.
- `scripts/e2e/second-container-clients.sh` runs unmodified Azure clients in a second container against the emulator on a Docker network without egress, with only the variables of `globalstack env --for-container` and the emulator's certificate, and prints a pass, fail or skip table. Verified this way: Azure CLI 2.92.0 (service principal sign-in, resource group, storage account, blob upload and download, Key Vault secret, ARM template deployment), the Bicep CLI 0.48.1 (compiled offline, deployed with the Azure CLI), Terraform 1.17.1 with azurerm 4.81.0 (`init` from a filesystem mirror, `plan`, `apply`, `destroy`) and the Azure SDK for Python (resource group, storage account, blob round trip). It never pulls a client image and is not part of CI. `docs/evaluation/second-container-clients.md` has the results, versions and limits, and `docs/iac/terraform-offline.md` describes the provider mirror and settings for Terraform without network access.
- `globalstack start` serves the messaging protocols of Service Bus and Event Hubs namespaces when `GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1` and `GLOBALSTACK_ACCEPT_MICROSOFT_EULA=Y` are both set. Creating a namespace through the management API starts Microsoft's Service Bus emulator (with SQL Server) or Event Hubs emulator (with Azurite) for it, on an internal Docker network, and loads the deployed queues, topics, subscriptions, rules, event hubs and consumer groups. Each namespace has a loopback AMQP port, and Event Hubs a Kafka port; the connection string is in `GET /_globalstack/health` under `messaging`. With the HTTPS listener on, a new AMQP over TLS listener (port 5671, `GLOBALSTACK_AMQPS_PORT`) routes `<namespace>.servicebus.windows.net` by TLS server name, so the connection string from `listKeys` works unchanged for a client that resolves the name to GlobalStack and trusts the local certificate. Without both variables nothing starts and a namespace stays a management record. Limits: images are never pulled and must be local; at most 3 namespaces of each kind; the emulators' quotas apply; they do not check SAS keys; an entity change restarts the namespace's emulator and a Service Bus namespace loses its messages. See `docs/services/README.md#service-bus-and-event-hubs-messaging`.
- Unmodified Azure clients in another container reach the emulator by Azure host name over HTTPS, on a network without egress, with environment variables only. `GLOBALSTACK_AZURE_PROXY=strict` turns on the proxy for Azure hostnames and refuses every other host for every caller, where `on` passes them through for callers on loopback. `GET /_globalstack/tls/certificate` serves the public certificate of the HTTPS listener, never the key, so a client container can trust it. `globalstack env --for-container <emulator-host>` prints the proxy, certificate and identity variables for such a client. The proxy now also answers for App Configuration, AI Search, Event Grid, Cognitive Services, IoT Hub and Databricks host names and sends them, and Functions and API Management names, to the listener of that service; before, the management API answered or the name was passed through. All of it is off by default. The sandbox profile check runs the management API, Blob storage and Key Vault this way with TLS verification on. See `docs/evaluation/container-networking.md`.
- Blob storage serves Put Block and Put Block List, with Shared Key or a managed identity token, so clients that upload in blocks (the Functions blob output binding among them) can write blobs. A block list can name committed, uncommitted and latest blocks; uncommitted blocks are held in memory only, and Get Block List is not implemented. The blob properties sent with a block list or with Put Blob (`x-ms-blob-content-md5`, `-content-encoding`, `-content-language`, `-cache-control`, `-content-disposition`) are stored and returned by `GET` and `HEAD`. Block uploads have emulator limits: 32 MiB per block, 256 MiB per committed blob, 256 MiB of uncommitted blocks per account, and Azure's 50,000 blocks per list and 100,000 uncommitted blocks per blob; see `docs/services/README.md`. Uncommitted blocks are discarded with their blob or container and after a week. A committed block list raises a `Microsoft.Storage.BlobCreated` event with `api` `PutBlockList`.
- Blob storage serves Set Blob Service Properties for the logging settings, and Get Blob Service Properties returns them. Turning logging on creates the `$logs` container, but no log blobs are written. The document is limited to 64 KiB. Metrics, CORS rules, soft delete, static website and a default service version are refused with `501`. With a managed identity token, `GET` needs a Blob data role and `PUT` needs Storage Account Contributor, Contributor or Owner; before, both answered `501`.
- Seeded fault injection on the grader interface. `PUT /grader/v1/faults` sets a plan of rules, `GET` returns it with per-rule match and hit counts, and `DELETE` clears it. A rule matches by listener, method, path glob and, on the management API, resource type, resource name glob and operation kind, and has one effect: `throttle`, `error`, `delay`, `slowProvisioning` or `failProvisioning`, scheduled with `probability`, `times`, `afterMatches`, `forSeconds` and `untilSeconds`. Throttle and error answers use the Azure shapes of the management API, Blob, Queue and Table Storage and Key Vault; other combinations are refused with `400`. Provisioning effects hold a resource in a non-terminal state that the normal polling routes show, then end it `Succeeded` or `Failed`; a failed resource in a template deployment fails the deployment. Decisions come from one seeded generator per rule and repeat for the same sequence of requests. A reset keeps the plan and restarts its counters (`?faults=clear` drops it), and snapshots do not hold it. Each injected fault is written to the activity log entry as `faults`, and no agent-facing listener exposes the routes or the plan. See `docs/evaluation/fault-injection.md`.
- A grader interface for evaluations in which an AI agent uses the emulator: a separate listener, off by default, enabled with `GLOBALSTACK_GRADER_PORT` and a required `GLOBALSTACK_GRADER_TOKEN` of at least 32 characters, bound to `GLOBALSTACK_GRADER_HOST` (default `127.0.0.1`). `/grader/v1/resources` lists stored resources, `/grader/v1/activity` returns a hash-chained log of every request the other listeners answered, without bodies or credentials, `/grader/v1/summary` gives counts, and `POST /grader/v1/reset` returns the instance to its just-started state. While it is enabled, `/_globalstack/state` and the portal's data routes answer `403` on the other listeners unless `GLOBALSTACK_ALLOW_AGENT_ADMIN=1`. See `docs/evaluation/grader-interface.md`.
- A sandbox profile check, `scripts/evaluation/sandbox-profile.mjs`, and a `Sandbox profile` workflow that runs it on every pull request and push to `main`. It runs the container image on a Docker network without egress, as a non-root user, with a read-only root file system, no capabilities and CPU, memory and process limits, drives the management API, Blob storage and Key Vault from a second container, verifies the grader's hash chain, checks that the emulator made no outbound connection attempt, and reports startup time and memory against thresholds. `docs/evaluation/sandbox-profile.md` gives the flags, the measured numbers and the limits of the check.
- A GitHub Actions setup action, `haawklabs/globalstack/.github/actions/setup-globalstack`. It installs a pinned `globalstack-azure` version, starts the emulator, waits for `globalstack status` to answer and writes the variables from `globalstack env` to `$GITHUB_ENV`. A `stop` action ends the emulator and prints its log. See `docs/ci/github-actions.md`.
- `docs/security/network-behaviour.md` lists every outbound network path in the shipped code, what triggers it, its default state and how to turn it off, along with what the listeners bind. No path that leaves the machine is on by default.
- With `GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1`, `globalstack start` runs the code of deployed apps. A Function App or Linux web app whose `linuxFxVersion` is `DOCKER|<image>` and a Container App start as containers from images already in the local Docker image store, and nothing is pulled. Function and web apps answer on the Functions port, and Container Apps answer on a new ingress listener (port 10018, `GLOBALSTACK_CONTAINER_APPS_PORT`). Function Apps and Container Apps get a managed identity endpoint and can reach the blob endpoints of deployed storage accounts named in their settings, checked against role assignments. Without the variable nothing changes: apps stay records and a container Function App answers 503 `NativeFunctionsWorkerNotProvisioned`. See `docs/services/README.md` for the limits.
- Function Apps run as Docker workloads fire their timer, queue and blob triggers and write queue and blob output bindings. The Functions host in the container polls the emulated storage itself, as it does on Azure. Besides host storage, an identity-based storage connection (`<prefix>__accountName`, `__blobServiceUri`, `__serviceUri` or `__queueServiceUri`) on a deployed account in the app's subscription is now reachable from the app. An Event Grid custom topic subscription with an `AzureFunction` destination now delivers EventGridEvent events to the function's Event Grid trigger; before, such subscriptions were skipped. A site with `publicNetworkAccess` `Disabled` takes no delivery, at most 8 deliveries run at once and 1,000 events wait; further events are dropped with a diagnostic. A blob trigger needs Storage Account Contributor, Contributor or Owner on host storage for the app's identity, because the Functions host turns on Blob service write logging there. In the container an `__accountName` setting is replaced by the matching service URI settings. Service Bus, Event Hubs and Cosmos DB triggers, blob triggers with `source: EventGrid` and storage bindings on connection strings do not run, and each is named on the emulator's error output when the app starts.
- `GLOBALSTACK_MIN_FREE_DISK_GIB` sets how much free disk must remain before a workload container is started. The default is 2 GiB; before, a fixed 40 GiB was required. When the check fails, the message says how much is free, how much is required and names the variable.
- `POST /grader/v1/reset` is a complete reset with default settings: the emulator closes the agent-facing listeners, discards everything it built at start and builds it again on the same ports, so Azure Policy state, Graph objects, logs, metrics, run histories and operation IDs are cleared with the resources. It answers `501` with a `notReset` list only when Cosmos DB or Docker workloads are enabled, and `partial=1` resets the rest. With `GLOBALSTACK_STATE_DIR`, the state file is rewritten to that of a first start.
- Named snapshots on the grader interface: `PUT /grader/v1/snapshots/<name>` saves the state in memory, `GET /grader/v1/snapshots` lists the saved ones, `POST /grader/v1/snapshots/<name>/restore` returns to one, and `DELETE` removes it. A snapshot holds the state document, Azure Policy state and the Azure activity log, and each response lists in `notCaptured` what it does not hold. `GLOBALSTACK_GRADER_SNAPSHOT_LIMIT` (default 16) bounds how many are kept.
- A monthly `Azure parity` job re-sends recorded Azure requests that create nothing (rejected requests, and reads or deletes of absent names) and reports per capability how many captures still get the same answer. `docs/conformance/azure-parity.md` describes its safety rules and limits.
- `GLOBALSTACK_OUTBOUND` sets a policy for calls to destinations that deployed resources name: Event Grid webhooks, Logic Apps `Http` actions, Data Factory Web and HTTP copy activities, API Management backends (HTTP, WebSocket, policy backends and OpenID configuration URLs) and custom script downloads of virtual machines. `open` (the default) allows any destination, `local` only loopback and the emulator's own listeners, `deny` none, and `allow:<list>` only the listed host names, `*.suffix` patterns, IP addresses and CIDR ranges. The check is made on every resolved address, the connection goes to the checked address, and each redirect hop is checked again. A refused call fails like an unreachable target, writes a line with the feature, resource, host and port to standard error, and is counted per feature under `outbound` in `GET /grader/v1/summary`. A value that is not valid stops the start. Destinations named by operator settings are not filtered. See `docs/security/network-behaviour.md`.

### Changed
- GCP Pulumi and Node.js SDK templates now require Node.js 22 or later and install from lockfiles. Updated parent dependencies remove vulnerable tar, glob, minimatch, OpenTelemetry and uuid dependency paths. Security CI audits these templates, and Dependabot includes them in weekly updates.
- Calls to destinations that deployed resources name are now refused, in every `GLOBALSTACK_OUTBOUND` mode including the default `open`, when the destination is a link-local or metadata address (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::254`) or the grader listener's port on an address of the machine. Before, they were sent. To allow one, name its address in an allow list, for example `GLOBALSTACK_OUTBOUND=allow:169.254.169.254,...`.
- With `GLOBALSTACK_GRADER_PORT` set and `GLOBALSTACK_OUTBOUND` unset, those calls reach only loopback and the emulator's own listeners (`local`), and the start banner says so. Set `GLOBALSTACK_OUTBOUND=open` for the earlier behaviour.
- A Logic Apps run or an Event Grid delivery that is still going when the emulator shuts down or a grader reset discards its state sends no further requests.

### Fixed
- The sandbox profile check, its documented `docker network create` command and the second-container client script create the network with `com.docker.network.bridge.gateway_mode_ipv4=isolated`. On a network created with `--internal` alone, a container could still connect to services the host listens on through the gateway address. The option needs Docker Engine 28 or later.
- Terraform azurerm, the Azure CLI and Azure PowerShell get Azure host names in the endpoints of storage accounts and vaults when they address `management.azure.com`, as through the proxy for Azure hostnames. Before, they got `.localhost` endpoints there too, which a client in another container cannot reach: `azurerm_storage_container` failed with `parsing Account ID: expected the account "<name>.blob.localhost" to use a domain suffix of "core.windows.net"`. Requests to the emulator's own address are unchanged.
- A template deployment is now checked as a whole before its first resource is written. Before, a template that Azure rejects could be accepted, or rejected with `400` after some of its resources had been written. The deployment answers `400` `InvalidTemplate` and writes nothing when a parameter has no value and no default, when a value is supplied for a parameter the template does not declare, when a value does not match the declared `type`, `allowedValues`, `minLength`, `maxLength`, `minValue` or `maxValue`, when `parameters()` or `variables()` names something the template does not define, when an expression has no value, when a resource has no `type` or `name` or their segments do not match, and when `dependsOn` names a resource the template does not define. Before, an unresolved name was written out as the text `undefined`, so a storage account or container of that name could be created. Parameter names match without regard to case, and a `null` value counts as no value, so the default applies. A Key Vault parameter reference is read from the local Key Vault when the vault is deployed and holds the secret (and the `secretVersion`, when one is named), and is reported back as the reference, not the value; otherwise it answers `501`. The vault's `enabledForTemplateDeployment` setting is not checked. An expression nested more than 256 levels deep is rejected.
- A nested deployment with `expressionEvaluationOptions.scope` `inner` no longer reads the parameters and variables of the template that contains it, and one evaluated in the outer scope now reads the variables of that template.
- A storage account `kind` that Azure does not know is rejected with `400` on a direct write. In a template deployment an invalid storage account name, SKU or kind fails the deployment with `400` `InvalidTemplateDeployment` before any resource is written. The code and message for an invalid kind are not captured from Azure.
- Writing a resource again after its provisioning failed now recovers it, as `docs/evaluation/fault-injection.md` says. Before, the answer to the second write said `Succeeded` but still carried `properties.error`, and reads, lists and `/grader/v1/resources` kept showing `Failed`. A write made while an injected failure is still pending does not cancel it. This applied to a `failProvisioning` fault on any resource type and to a managed cluster that failed for its network plugin.

## [0.1.4] - 2026-12-11

### Fixed
- The document scenario's dead-letter replay check polls again when a just-restarted workflow has no history yet. Before, a read that arrived before the Durable runtime wrote any history stopped the faults profile early.
- The support agent scenario's model client waits as long as Azure OpenAI asks after a rate limit, up to 30 seconds. Before, it waited at most 4 seconds, used up its attempts while the limit still held, and the workflow step was retried about 37 seconds later.

## [0.1.3] - 2026-12-10

### Added
- Runner platforms `azure-azd` and `azure-powershell`: the staged pipeline now runs `azd up` and `azd down`, and Az PowerShell scripts, in containers built on Microsoft's images for those tools.
- The conformance model documents which credentials each listener verifies by default and the limits that apply to every resource type.
- `docs/coverage/azure-evidence.md`, generated by `npm run docs:evidence`: Azure captures, accepted answers and local replays per capability.
- `azd up`, `azd provision` and `azd down` work through a new proxy for Azure hostnames: `globalstack start --proxy` (or `GLOBALSTACK_AZURE_PROXY=on`) and `globalstack env --tool azd`. `scripts/e2e/azd-smoke.sh` checks it in CI. See `docs/iac/azd.md` for how it works, security notes and limits.
- Deployments keep their `tags`, report `outputResources`, and are listed at subscription scope.
- Azure PowerShell works as a registered environment: `globalstack env --tool pwsh` prints the setup, and `scripts/e2e/azure-powershell-smoke.sh` checks group, storage and Key Vault cmdlets in CI. See `docs/iac/azure-powershell.md` for setup and limits.
- The subscription location list is Azure's full region list with display names, geography, paired regions and zone mappings. Resource group inventories accept `$filter` on `resourceType`, `name` and `resourceGroup`.
- Table storage answers `GET Tables('<name>')` and accepts `Tables()` for the table collection. Blob listings accept the `copy` and `snapshots` include values.
- `globalstack doctor` checks the local setup and says what to fix: Node.js, ports, the running emulator, Docker, identity variables, the local certificate, and whether Terraform, the Azure CLI and Pulumi point at GlobalStack or at Azure. `--json` lists every check.
- More Azure CLI commands run unchanged, checked by `scripts/e2e/azure-cli-smoke.sh` in CI: `az tag`, `az deployment group list`, `az storage container` and `az storage blob`, `az keyvault secret`, `az appservice plan`, `az webapp`, `az functionapp create` and `az servicebus`. For the Azure CLI, storage accounts and vaults report local endpoints served by the HTTPS listener.
- Tags at resource group and resource scope (`Microsoft.Resources/tags/default`), resource group deployment lists, App Service regions and runtime stack catalogs, the site publishing profile, and the default `RootManageSharedAccessKey` rule of a Service Bus namespace.
- `globalstack start --tls` serves the management API over HTTPS (port 4771, `GLOBALSTACK_TLS_PORT`) with a local certificate that is generated once and kept in `~/.globalstack/tls`. No TLS proxy is needed for tools that refuse plain HTTP.
- Azure CLI as a registered cloud: `globalstack env --tool az` prints the commands that register the running instance and sign in, in a CLI configuration of its own. `az group`, `az storage account`, `az keyvault` and `az resource list` commands run unchanged.
- `GET /subscriptions`, storage account name availability, and `$expand` and `resourceGroup`/`name` filters on the subscription resource list, with shapes captured from Azure.
- Saved state now includes data-plane contents: blobs, queue messages, table entities, Key Vault secrets and keys, and App Configuration key-values. They survive a restart and travel with `globalstack state export` and `import`.
- `globalstack state export <file>`, `globalstack state import <file>` and `globalstack state reset` for a running instance, backed by `/_globalstack/state` on the management API. Import and reset keep the local data planes in step.
- Optional persistent state: with `GLOBALSTACK_STATE_DIR` set, control-plane resources, deployments and soft-deleted vaults are loaded at start and saved at intervals (`GLOBALSTACK_STATE_SAVE_INTERVAL_SECONDS`, default 30) and at shutdown, in the versioned `globalstack-state` format. Data-plane contents are not saved yet. See `docs/state.md`.
- Terraform `azurerm` 4.x applies, plans without changes and destroys Service Bus namespaces, queues, topics and subscriptions, Event Hubs namespaces, event hubs and consumer groups, and Cosmos DB accounts, SQL databases and containers.
- Service Bus and Event Hubs namespaces have the default network rule set (`networkRuleSets/default`).
- Event Hubs: `listKeys` for namespace authorization rules, consumer groups, and the `kafkaEnabled`, `zoneRedundant`, `isAutoInflateEnabled` and `maximumThroughputUnits` namespace fields.
- Cosmos DB accounts report `locations`, `readLocations`, `writeLocations`, `failoverPolicies` and Azure's defaults for backup policy, consistency policy and minimal TLS version. `throughputSettings/default` can be read for SQL databases and containers.
- Terraform `azurerm` 4.x applies, plans without changes and destroys `azurerm_service_plan`, `azurerm_linux_web_app` and `azurerm_linux_function_app` with app settings.
- `POST /subscriptions/{id}/providers/Microsoft.Web/checknameavailability` for site names.
- Site settings documents with Azure's defaults: `config/logs`, `config/authsettings`, `config/authsettingsV2`, `config/metadata`, `config/azurestorageaccounts`, the backup configuration and `basicPublishingCredentialsPolicies/ftp` and `scm`. They are stored and returned; they do not change how the local site runs.
- Function Apps answer `config/connectionstrings`, `config/publishingcredentials/list` and `config/slotConfigNames` like web apps.
- Terraform `azurerm` 4.x applies, plans without changes and destroys virtual networks, subnets, network security groups and rules, subnet associations, public IPs, private DNS zones with virtual network links, and private endpoints with a DNS zone group.
- A private DNS zone is created with its SOA record set, as on Azure.
- Terraform `azurerm` 4.x applies, plans without changes and destroys `azurerm_key_vault` (access policy and RBAC mode), `azurerm_key_vault_access_policy`, `azurerm_key_vault_secret` and `azurerm_role_assignment` with a built-in role name. For azurerm, a vault reports its `vaultUri` as `https://<vault>.vault.localhost:<port>/`, which the management port serves.
- Deleted Key Vaults are soft-deleted as on Azure: `deletedVaults` can be read and listed, the name stays taken (409 `ConflictError`) until the vault is purged or recovered with `createMode: recover`, and `purge` is a long-running operation. Purge protection is not enforced and a recovered vault has no secrets.
- `PUT vaults/{name}/accessPolicies/{add|replace|remove}` updates the vault's access policies and returns the result.
- Role definition reads at any scope include Azure's built-in roles, by `roleName` or `type` filter or by ID.
- `GET /subscriptions/{id}/resources` lists top-level resources, optionally with `$filter=resourceType eq '<type>'`.
- `GET /subscriptions/{id}/providers/{namespace}/{type}` lists the resources of a top-level type across every resource group, which is what `az storage account list` without a resource group asks for. An unknown type answers 404 `InvalidResourceType` and an unknown namespace 404 `InvalidResourceNamespace`, as captured from Azure.

### Changed
- Event Hubs namespaces answer with Azure's codes for a name of the wrong length (`NamespaceUnavailable`) and a SKU capacity out of range (`ValidateResourceInfoFailedWithSkuCapacityOutOfRange`, valid range 1 to 40). Six namespace captures were retaken from Azure with the provider registered and are replayed in the unit suite.
- Capability labels state what the default process runs. Blob, Queue, Functions, Cosmos, Service Bus, Event Hubs and App Configuration were labelled as backed by Microsoft's emulators; they are GlobalStack's own code, and the known gaps now say where a listener is missing.
- An API Management API created without `subscriptionRequired` requires a subscription key, as on Azure. Before, it defaulted to open.
- A completed delete of a resource without its own delete handler answers 200 with no body. Before, it carried an invented `{ status: "Deleted" }` body.
- Management error messages use Azure's wording for missing resources, missing parents, malformed tags and unprovisioned storage accounts. The replay of Azure captures now compares the message text: 361 of 404 match, and the rest are listed in `fixtures/local-expectations/message-mismatches.json`.
- Resources in a template deployment are checked against Azure's API versions and regions, the same as direct requests.
- An HTTP function with no worker answers `501 GlobalStackFunctionRuntimeNotConfigured`. Before, the emulator returned an echo of the request as if the function had run. `GLOBALSTACK_FUNCTIONS_ECHO=on` brings the echo back for routing tests.
- A child resource type is stored only when it is registered. An unregistered child under an emulated parent answers `501 GlobalStackResourceTypeNotEmulated` instead of being saved as `Succeeded`.
- API versions and regions are checked per resource type against lists captured from Azure. An unknown version answers `NoRegisteredProviderFound` or `InvalidResourceType` and an unknown region answers `LocationNotAvailableForResourceType`, with Azure's messages. Before, any version string was accepted.
- Resource Manager bodies no longer carry the emulator's own fields (`globalstack`, `apiVersion`, `resourceGroupName`, `globalstackDeploymentSteps`). Send `x-globalstack-diagnostics: include` to get the diagnostics back.
- Every Resource Manager answer has `x-ms-request-id`, `x-ms-correlation-request-id` and `x-ms-routing-request-id`.
- An operation status URL with an ID the emulator never issued answers 404 with Azure's body instead of `Succeeded`.
- Routes the emulator does not have answer `501 GlobalStackRouteNotImplemented` instead of `404`, on the management API and on the Container Registry, Functions, App Configuration and Event Hubs endpoints.
- App Service plan SKU names and tiers are read without regard to case and reported in Azure's spelling with `size` and `family`. A site reports its plan tier in `properties.sku` and its `resourceGroup`.
- A Linux Function App created without `serverFarmId` gets a consumption plan named `<Region>LinuxDynamicPlan`, as in Azure, instead of a validation error.
- Storage accounts always report `networkAcls`. The `Location` header of an asynchronous create now points at the resource.
- The Compose file keeps control-plane state in the mounted volume (`GLOBALSTACK_STATE_DIR=/var/lib/globalstack/state`) and can run the container as your user through `GLOBALSTACK_UID` and `GLOBALSTACK_GID`. A state directory that is not writable now stops the start with an error.
- The README and the getting started guide show how to install `globalstack-azure` from the npm registry.

### Fixed
- The support agent scenario keys its tool audit records on the call's position in the run. Before, a retried activity wrote duplicate records, which made the `AGT.flow.audit` check fail now and then.
- `globalstack env --tool az` points the Azure CLI at a certificate bundle that also holds the public roots, so `az bicep install` and deployments of Bicep files work while the CLI is registered with GlobalStack.
- `az deployment group create` and `az deployment group validate` work: the request body the Azure CLI writes (the template under an unquoted `template:` key, or as a JSON string) is accepted, an output that reads `reference()` no longer fails validation, and validation of a registered resource type outside the captured shapes uses the same provider checks as a PUT.
- Creating a Service Bus queue, topic or subscription, an event hub, a consumer group, a Cosmos DB account, SQL database or container answers 200, not 201. Deleting a Cosmos DB account, SQL database or container answers 204 with no body.
- A Service Bus topic accepts `maxSizeInMegabytes: 0` as the default size and durations with fractional seconds, such as Azure's own default `P10675199DT2H48M5.4775807S`.
- A Service Bus subscription that is not client-affine no longer returns `clientAffineProperties`.
- Creating an App Service plan, a site or a site config document answers 200, as on Azure, not 201. The plan type is matched in any letter case.
- A site `PUT` without `kind` creates a web app that matches the plan (`app,linux` on a Linux plan), as on Azure. It used to be rejected.
- A subnet `PUT` that leaves out the network security group, route table or NAT gateway now detaches it, as on Azure. The old association used to stay.

## [0.1.2] - 2026-12-09

### Added
- The release workflow can publish the `globalstack-azure` tarball to the npm registry through npm trusted publishing, with no stored token. The job runs when the repository variable `NPM_PUBLISH` is `true`. The root package is no longer marked private.

### Changed
- The README and the getting started guide show how to run the published container image.

## [0.1.1] - 2026-12-09

### Added
- Terraform `azurerm` 4.x applies, plans without changes and destroys an `azurerm_storage_account` with an `azurerm_storage_container` and an `azurerm_storage_queue`, with default provider settings. For azurerm, storage account endpoints and `suffixes.storage` in the cloud metadata document point at `<account>.<service>.localhost` on the management port, which now serves those hostnames, so no storage request goes to Azure; `GLOBALSTACK_STORAGE_ENDPOINT_SUFFIX` does the same for every client. New reads: Get Service Properties on the blob, queue and table listeners, and the `default` blob and file services of an account through the management API. Set Service Properties answers 501.
- First step of Terraform `azurerm` support: azurerm 4.x reads the cloud metadata document through `metadata_host`, signs in with a client ID and secret, passes its resource provider checks with default settings, and applies, plans and destroys an `azurerm_resource_group`. Other azurerm resources are not supported yet. Listing a resource group's resources accepts `$expand=provisioningState` and `$top`.
- Release images carry an SPDX SBOM attestation in the registry, next to the build provenance. `THIRD_PARTY_NOTICES.md` lists the container images GlobalStack pulls at run time with their licenses, the brand fonts and the Azure REST API specification reference.
- Network security groups, their security rules and public IP prefixes as metadata-only ARM resources. Responses, defaults and validation errors follow Azure captures; other request shapes answer 501. No traffic is filtered.
- A NAT gateway can reference one public IP prefix and set an idle timeout of 4 to 120 minutes, and reports the subnets that use it. A subnet can reference a network security group, alone or with a NAT gateway; the reference is checked against the stored group.
- The App Configuration Data Reader, Key Vault Certificates Officer, Key Vault Certificate User and Key Vault Crypto Service Encryption User roles can be assigned. Key Vault Certificate User authorizes secret reads, as in Azure; the other three are stored as assignments only, because the local App Configuration endpoint does not check roles and certificate and key operations with workload tokens are not implemented.
- The Azure Service Bus Data Owner role can be assigned and authorizes send and receive on the Service Bus data plane.
- The `listCredentials` and `listConnectionStrings` template functions, with the matching ARM actions: Container Registry `listCredentials`, and Cosmos DB account `listKeys`, `readonlykeys` and `listConnectionStrings` (SQL and MongoDB shapes). Values derive from the resource ID, so a template and the route agree. The local Cosmos DB and Container Registry endpoints do not check these values.
- The API Management `cors` inbound policy. The local gateway answers preflight requests, terminates unmatched cross-origin requests and adds the `Access-Control-*` and `Vary` headers as an Azure capture shows, and rejects invalid policies with Azure's validation errors. `*` in `expose-headers`, policy expressions and `cors` inside `choose` are refused when the policy is saved.
- Azure Container Instances container groups (`Microsoft.ContainerInstance/containerGroups`): create, update, get, list, delete, start, stop, restart and container logs, with responses, defaults and validation errors that follow Azure captures. With `GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1` a group's container runs locally and reports its real state and logs; without it the group is a record only. A group holds one Linux container; other request shapes answer 501 and name the property.
- The API Management `rate-limit` and `set-query-parameter` inbound policies and `set-header` in the `on-error` section. Call counting, the 429 response and its headers, the rewritten backend query, the errors that run `on-error` and the save-time validation errors follow an Azure capture. Nested `api` and `operation` limits, a `rate-limit` without a positive `calls` value, and `on-error` policies other than `<base />` and `set-header` are refused when the policy is saved.
- Event Grid system topics with an Event Hubs namespace source (`Microsoft.Eventhub.Namespaces`, any casing), and system topic subscriptions that deliver to an event hub. A Storage `BlobCreated` or `BlobDeleted` event reaches the local event hub as Azure sends it: an Event Grid schema array with the `aeg-*` properties. Event Hubs topics emit no events locally, because Capture is not emulated. Topic types Azure lists but GlobalStack does not emulate answer 501; unknown types answer Azure's 400.

### Changed
- The emulator image is built on Node.js 26 (`node:26-bookworm-slim`) instead of Node.js 22.
- Azurite, the Cosmos DB emulator, the App Configuration emulator, SQL Server, PostgreSQL with pgvector, the OCI registry and the Ubuntu 22.04 and 24.04 images for local virtual machines are pinned by version tag and digest in the official emulator options, the generated Compose file, the compute runtime and the storage and PostgreSQL tests. Each pin is the image its floating tag pointed to; SQL Server uses the digest the Azure SQL engine already runs.
- Images that GlobalStack builds locally are tagged `ghcr.io/haawklabs/globalstack/<name>:<tag>` instead of `globalstack/<name>:<tag>`. The old names belong to a Docker Hub namespace the project does not control, so a missing image could have been pulled from it. Rebuild local images, and update `GLOBALSTACK_AZURE_IMAGE` or `GLOBALSTACK_RUNNER_IMAGE` if you set them to the old names.
- GlobalStack no longer accepts Microsoft's license terms on your behalf. The Azure SQL engine, the isolated Service Bus backend and the support-agent scenario require `GLOBALSTACK_ACCEPT_MICROSOFT_EULA=Y`, and the generated Compose file for Microsoft's emulators passes `ACCEPT_EULA=N` unless it is set.
- Deleting a NAT gateway that subnets still use answers 400 `CannotDeleteNatGatewayAssociatedToSubnet`, as Azure does, instead of 501.
- Assigning a built-in role the local runtime does not support answers 501 `GlobalStackRoleNotSupported` and names the role, instead of a request content error.

### Fixed
- Reading an unknown resource provider namespace answers 404 `InvalidResourceNamespace`, and a resource group inventory request with `$top=0` answers 400 `InvalidTopInQueryString`, as Azure does. The `default` blob, file, queue and table services of a storage account report the properties Azure reports for a new account.
- The emulator container image includes `LICENSE`, `NOTICE` and `THIRD_PARTY_NOTICES.md` in `/opt/globalstack`, as the Apache-2.0 license requires for redistributed copies.
- A native Functions worker whose `host.json` asks for an extension bundle version the image does not contain fails at once and names the requested range and the bundled versions. Local workers cannot download bundles, and the host gave no error before the startup timeout.
- Template `listKeys()` returns the result of the provider's listKeys route for storage accounts, Service Bus rules, Event Grid topics and Cognitive Services accounts.
- Template variables are resolved on demand, so a variable or a variable copy loop can use one declared after it.
- A Bicep module whose parameters read another resource is expanded after that resource is deployed, and conditional module parameters are evaluated.
- `reference()` and `listKeys()` accept symbolic names, module outputs can be read below `.value`, and resources declared as `existing` are no longer written.
- App Service plans that omit `kind` with `reserved: true`, use `app,linux` or set `maximumElasticWorkerCount` on a dedicated plan are accepted and stored as Azure stores them.
- Template function names and `parameters()` and `variables()` names are matched without regard to case, as are property names after `reference()`.
- `resourceId()`, `subscriptionResourceId()` and `extensionResourceId()` accept a resource type with a trailing slash.
- `format()` follows .NET composite formatting: `{{` and `}}` are literal braces, and alignment and the `N`, `D` and `X` numeric formats are applied.
- A doubled single quote inside a template string literal is read as one quote.
- `concat()` joins strings with integers, such as a name built with `copyIndex()`.
- `copyIndex()` without a loop name inside a property loop returns the resource iteration instead of the property iteration.
- The `deployment()`, `utcNow()` and `newGuid()` template functions. `utcNow()` and `newGuid()` are accepted only in parameter default values, and `deployment()` has no `templateLink` for an inline template, as in Azure.
- `reference()` and `list*()` accept the name of a resource declared in the same template and wait for it to be deployed, and `dependsOn` accepts resource names and copy loop names.
- Template `listCallbackUrl()` returns the callback URL of a Logic Apps workflow trigger.
- A deployment response lists each parameter with the value it was deployed with, including evaluated defaults, instead of omitting defaults that use template functions.

## [0.1.0] - 2026-12-08

First release. Supported operations vary by service; see [service scope](docs/SERVICE-SCOPE.md) and the [conformance model](docs/CONFORMANCE-MODEL.md).

### Added
- A local Azure Resource Manager API: resource groups, ARM template deployments, managed identities and the resource types in the capability registry. Unknown resource types and missing `api-version` values are rejected. Provider validation replays sanitized Azure captures. State is held in memory.
- Local data-plane routers for selected services, including Blob, Queue and Table storage, Azure Files, Key Vault, App Configuration, Event Grid, Event Hubs, Functions HTTP triggers, Front Door and CDN endpoints, AI Search, API Management, Cosmos DB for NoSQL, Container Registry, IoT Hub, Digital Twins and the AKS Kubernetes API.
- Integrations with official emulators, such as Azurite and the Service Bus emulator, and with local PostgreSQL, MySQL and Redis backends.
- Platform runners for Bicep, ARM JSON, Terraform and OpenTofu (AzAPI), Pulumi TypeScript, Python and YAML (Azure Native), Ansible and the Azure CLI, each running build, lint, unit-test, deploy, integration-test and destroy stages.
- Conformance tooling: capture, classify and replay Azure API calls, and generate local expectations and service scope documentation.
- `npm run demo`, a self-checking quickstart that needs no Docker or Azure account.
- Azure Compute: virtual machines, scale sets, managed disks and network interfaces, with power actions, run command and the CustomScript extension. Linux Ubuntu VMs run as containers when Docker workloads are enabled. An instance metadata service on `GLOBALSTACK_IMDS_PORT` serves instance metadata and managed identity tokens.
- An isolated GCP emulator workspace under `gcp/`.
- The management API listens on port 4770 by default. Set `GLOBALSTACK_ARM_PORT` to change it. The runner HTTPS proxy uses port 4771 and the native deploy helpers use 4772, 4773 and 4775.
- A `globalstack` command: `start` (with `--port`, `--host` and `--random-ports`), `status` and `env`, which prints the variables that point Azure tools at the emulator. `/_globalstack/health` now reports the version and the listening endpoints. A busy port fails with the variable or flag that moves it.
- The npm package is named `globalstack-azure` and installs the `globalstack` command.
- A release workflow, started by a `vMAJOR.MINOR.PATCH` tag, that builds the npm tarball and a multi-architecture container image, attaches a CycloneDX SBOM, checksums and build provenance, and creates the GitHub Release from this changelog. See [releasing](docs/RELEASING.md).
- Blob storage List Containers (`GET /?comp=list`) with prefix, `maxresults` and marker paging.
- User guides: [getting started](docs/getting-started.md), [endpoints](docs/endpoints.md), [configuration](docs/configuration.md), [troubleshooting](docs/troubleshooting.md), [supported services](docs/services/README.md) and one guide per IaC tool under [docs/iac](docs/iac/README.md).

### Security
- Every Azure listener checks the `Host` header to block DNS rebinding. Loopback names, IP addresses, Azure service hostnames, the configured bind host and hosts in `GLOBALSTACK_ALLOWED_HOSTS` are accepted; other hosts get `403 HostNotAllowed`. `trafficmanager.net` and `azurecontainerapps.io` names are not accepted, and `azmk8s.io` names are accepted only for registered local clusters.
- The GCP listener applies the same check with `googleapis.com` hostnames. Cloud Tasks dispatch only to `localhost`, loopback addresses and hosts in `GLOBALSTACK_ALLOWED_HOSTS`, and do not follow redirects.
- Azure and GCP listeners reject browser requests whose `Origin` is not a loopback page, the request host, a host in `GLOBALSTACK_ALLOWED_HOSTS` or an origin in `GLOBALSTACK_ALLOWED_ORIGINS`.
- Docker-backed features (local AKS clusters, native Functions and Container Apps workers, the isolated Service Bus backend) run only when `GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1` is set. Otherwise the API returns a `DockerWorkloadsDisabled` error that explains how to enable them, and AKS clusters stay metadata-only.
- The k3s image tag for local AKS clusters is built only from a plain Kubernetes version, such as `1.29` or `1.29.2`.
- The emulator image runs as a non-root user from a digest-pinned base and declares a health check. The default Compose file mounts no Docker socket, runs with a read-only root filesystem, drops all capabilities and sets `no-new-privileges`; socket access is an opt-in override. Runner and backend images are pinned by digest, and runner tools are downloaded with checksum verification.
- The 401 response names the fixed local bearer token, and the 403 response reports the local object ID.
- [SECURITY.md](SECURITY.md) describes the threat model.
