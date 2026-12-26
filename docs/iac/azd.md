# Azure Developer CLI (azd)

`azd up`, `azd provision` and `azd down` work against GlobalStack through its proxy for Azure hostnames.

azd cannot be pointed at another Resource Manager endpoint: it always calls `management.azure.com` and `login.microsoftonline.com`. GlobalStack therefore offers an HTTPS proxy on the management port. azd is told to use the proxy, and the proxy answers for Azure hostnames itself instead of forwarding them.

## Set up

Start the emulator with the proxy. `--proxy` implies `--tls`:

```bash
npx globalstack start --proxy
```

In another shell, send azd through the proxy and sign in:

```bash
eval "$(npx globalstack env --tool azd)"
```

PowerShell: `npx globalstack env --tool azd --shell powershell | Out-String | Invoke-Expression`.

`globalstack env --tool azd` prints these steps for the running instance:

- `AZD_CONFIG_DIR` is set to `~/.globalstack/azd`, so azd keeps this sign-in apart from your Azure sign-in.
- `HTTPS_PROXY` is set to the management port, for example `http://127.0.0.1:4770`.
- `SSL_CERT_FILE` is set to `globalstack-proxy-roots.crt`: the public roots Node.js ships plus the local certificate. azd then accepts both the proxy's answers and real sites such as the Bicep download.
- `azd auth login` signs in with the local identity.

Then use azd as usual:

```bash
azd env new local --subscription "$AZURE_SUBSCRIPTION_ID" --location eastus
azd up
azd down --force --purge
```

Every tool started from that shell uses the proxy. Open a new shell to reach Azure again.

## How the proxy works

- A `CONNECT` to `management.azure.com`, `login.microsoftonline.com`, `graph.microsoft.com`, or a name under `core.windows.net`, `vault.azure.net`, `azurewebsites.net`, `azurecr.io`, `azure-api.net`, `azconfig.io`, `search.windows.net`, `eventgrid.azure.net`, `cognitiveservices.azure.com`, `openai.azure.com`, `azure-devices.net` or `azuredatabricks.net` is answered by GlobalStack. Names of App Configuration, Functions and App Service, API Management, AI Search, Event Grid, Cognitive Services, IoT Hub and Databricks go to the listener of that service. TLS ends at the emulator with a certificate issued for that hostname by the local certificate.
- A `CONNECT` to any other host on port 443 is passed through untouched, for callers on the same machine only. azd uses this to download the Bicep CLI on first use.
- Other ports and plain HTTP proxy requests are refused.
- The proxy is off unless `--proxy` or `GLOBALSTACK_AZURE_PROXY=on` is given.

Security notes:

- The private key of the local certificate can sign a certificate for any hostname. It is created on your machine, kept in `~/.globalstack/tls` with owner-only permissions, and never leaves it. Trust the certificate per tool, through variables such as `SSL_CERT_FILE`. Do not add it to the system trust store.
- With the proxy on, any program on your machine can use the management port to open connections to other hosts on port 443. Callers from other machines are refused that, whatever the bind address.

## Verified

Verified with azd 1.11.0 in Microsoft's `azure-dev-cli-apps` container on Linux. `scripts/e2e/azd-smoke.sh` runs `azd up` and `azd down` on `scripts/e2e/azd-sample` in CI in the merge queue and once a day: a subscription-scope Bicep template that creates a resource group and a storage account through a module.

## Limits

- Only provisioning is verified. `azd deploy` of application code to App Service, Functions or Container Apps is not.
- Newer azd versions are not yet verified.
- `SSL_CERT_FILE` is honoured by azd on Linux. On macOS and Windows azd uses the system trust store, which this setup does not change, so run azd in a Linux container or WSL.
- Bicep templates are subject to the same template validation limits as other deployments. See [Bicep](bicep.md).

## Runner platform

The `azure-azd` platform runs a task through the staged runner pipeline (build, lint, unit tests, deploy, provider lifecycle, integration tests, destroy) in a container built on Microsoft's image for azd. The task supplies `azure.yaml` and `infra/`; the runner signs in, points the tool at the emulator and records a report for each stage.

```bash
npm run smoke:platform-runners -- --platform=azure-azd
```

See the [platform lifecycle runbook](../runbooks/PLATFORM-RUNNER-LIFECYCLE.md) for the stages and the reports.
