# Run the full document application

The sample uploads a document to Blob Storage. Event Grid and Queue Storage trigger a Functions worker. The worker uses Key Vault, scans the document in a container, writes to PostgreSQL and indexes the result in Search. The test asks for the indexed text through the API gateway and a local AI endpoint with a fixed response. It also tests refused uploads, secret access and gateway requests.

## Run the sample

Install the checkout dependencies from [Getting started](../getting-started.md#install). For the sample, install its dependencies with `npm ci --ignore-scripts --prefix experiments/production-scenarios/document-app`.

The sample needs a dedicated Linux host with local Docker and OpenSSL for local certificates. Keep at least 40 GiB of free disk space after the images are prepared. Follow the [host input policy and reserved cgroup setup](../security/network-behaviour.md#linux-host-input-policy-for-docker-workloads). It requires cgroup v2, nftables and permission to read the rules so workload callbacks reach only approved host sockets. Use a Linux host or VM where you can configure that policy.

Run this from the checkout root in Bash.

```bash
(
  pid=$BASHPID
  sudo tee /sys/fs/cgroup/globalstack/cgroup.procs <<<"$pid" >/dev/null || exit 1
  GLOBALSTACK_WORKLOAD_GATEWAY=verify-sudo exec npm run e2e:scenarios -- --only=full-application --timeout-minutes=20
)
```

The sample starts its own emulator with `templates/full-application.env`. It prepares the images, starts PostgreSQL and the fixed response server, runs the document checks and stops the services. On success, expect a line beginning with `OK full-application` and the path to `regression-report.json`. Without consent, the runner prints one line with the licence links and records Service Bus, Event Hubs and Azure SQL as omitted in the report.

## Include the licensed services

Read the terms for the [Service Bus emulator](https://github.com/Azure/azure-service-bus-emulator-installer/blob/main/EMULATOR_EULA.txt), [Event Hubs emulator](https://github.com/Azure/azure-event-hubs-emulator-installer/blob/main/EMULATOR_EULA.md) and [SQL Server container image](https://learn.microsoft.com/sql/linux/sql-server-linux-configure-environment-variables). The licensed run needs a Linux x86_64 Docker host with room for two SQL Server containers, one for Service Bus and one for Azure SQL. Each is limited to 2 GiB. Allow space for both alongside the messaging and document workloads. Install the SQL client with `npm ci --ignore-scripts --prefix experiments/production-scenarios/support-agent-app`. If you accept the terms, run the sample from the checkout root in Bash.

```bash
(
  pid=$BASHPID
  sudo tee /sys/fs/cgroup/globalstack/cgroup.procs <<<"$pid" >/dev/null || exit 1
  GLOBALSTACK_WORKLOAD_GATEWAY=verify-sudo GLOBALSTACK_ACCEPT_MICROSOFT_EULA=Y exec npm run e2e:scenarios -- --only=full-application --timeout-minutes=20
)
```

This run also requires a message round trip on each messaging service and an encrypted Azure SQL query.

## Keep an emulator running for your own deployments

If you accept the terms, prepare the pinned images and supply the PostgreSQL server and local model endpoint for your deployment. See the [configuration reference](../configuration.md) for settings. Values already set in your shell take precedence over the shared file.

```bash
(
  pid=$BASHPID
  sudo tee /sys/fs/cgroup/globalstack/cgroup.procs <<<"$pid" >/dev/null || exit 1
  GLOBALSTACK_WORKLOAD_GATEWAY=verify-sudo GLOBALSTACK_ACCEPT_MICROSOFT_EULA=Y GLOBALSTACK_SQL_PORT=1433 exec node --env-file=templates/full-application.env bin/globalstack.mjs start
)
```

## Stop and clean up

Press Ctrl+C to stop the emulator or interrupt the sample. Let cleanup finish. If the process was killed, identify the containers and networks from that run before removing them. Delete the sample's report directory when you no longer need it. Keep `runner.log` and private diagnostics local.
