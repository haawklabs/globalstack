# GitHub Actions

The `setup-globalstack` action installs the GlobalStack CLI on a runner, starts the emulator in the background, waits until it answers and exports the variables that point Azure tools at it. Later steps in the same job then deploy to the emulator in place of Azure.

It runs on Ubuntu runners and needs Node.js 22.23 or later on the runner. It uses no other action and no secrets.

## Example

```yaml
name: Infrastructure test
on:
  pull_request:
permissions:
  contents: read
jobs:
  deploy:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - uses: actions/setup-node@v7
        with:
          node-version: 22
      - uses: haawklabs/globalstack/.github/actions/setup-globalstack@main
      - name: Create a resource group
        run: |
          curl --fail --silent --show-error --request PUT \
            --header "Authorization: Bearer globalstack-local-token" --header "Content-Type: application/json" \
            --data '{"location":"eastus"}' \
            "$GLOBALSTACK_ENDPOINT/subscriptions/$ARM_SUBSCRIPTION_ID/resourcegroups/rg-ci?api-version=2021-04-01"
      - name: Stop GlobalStack
        if: always()
        uses: haawklabs/globalstack/.github/actions/setup-globalstack/stop@main
      - name: Upload the emulator log
        if: always()
        uses: actions/upload-artifact@v7
        with:
          name: globalstack-log
          path: ${{ env.GLOBALSTACK_LOG_FILE }}
          if-no-files-found: ignore
```

The example follows `main`. The action is part of every release tag from version 0.1.5 on. For a repeatable build, replace `@main` with such a tag or with a commit SHA, and pin the other actions the same way.

## What the action does

1. Runs `npm install --global --ignore-scripts globalstack-azure@<version>`.
2. Starts `globalstack start --port <port>` in the background and writes its output to a log file in the runner's temporary directory.
3. Runs `globalstack status` once a second until the emulator answers, and fails the step with the log when it does not answer within `wait-seconds` or the process exits.
4. Writes every variable that `globalstack env` prints to `$GITHUB_ENV`, together with `GLOBALSTACK_PID` and `GLOBALSTACK_LOG_FILE`.

The exported variables are the ones listed in [Getting started](../getting-started.md): `GLOBALSTACK_ENDPOINT`, the `ARM_*` and `AZURE_*` endpoint and identity variables, and the data-plane endpoints such as `AZURE_STORAGE_BLOB_ENDPOINT`. The identity values are fixed and public. They are not secrets.

## Inputs

| Input | Default | Effect |
|---|---|---|
| `version` | the version of the release that holds the action | Exact version of the `globalstack-azure` npm package to install. |
| `install` | `true` | `false` skips the install and uses a `globalstack` command that is already on `PATH`. |
| `port` | `4770` | Management API port. |
| `random-ports` | `false` | `true` passes `--random-ports`, so every other listener binds a free port. Use it when a default port is taken on the runner. The exported data-plane variables carry the ports that were bound. |
| `tls` | `false` | `true` passes `--tls`, which also serves the management API over HTTPS on port 4771. |
| `wait-seconds` | `60` | How long to wait for the emulator to answer. |

## Outputs

| Output | Value |
|---|---|
| `endpoint` | Management API URL, for example `http://127.0.0.1:4770`. |
| `pid` | Process ID of the emulator. |
| `log-file` | File that receives the emulator output. |

## Azure CLI

The Azure CLI refuses a plain HTTP management endpoint. Start the emulator with `tls: true`, then let the CLI print its own setup at the top of each step that calls `az`:

```yaml
      - uses: haawklabs/globalstack/.github/actions/setup-globalstack@main
        with:
          tls: 'true'
      - name: Deploy with the Azure CLI
        run: |
          eval "$(globalstack env --tool az)"
          az group create --name rg-ci --location eastus
```

`globalstack env --tool az` sets `AZURE_CONFIG_DIR` and `REQUESTS_CA_BUNDLE` for that shell only, so repeat the `eval` line in every step that uses `az`. See [Azure CLI](../iac/azure-cli.md) for what works.

Terraform providers and other tools that insist on HTTPS are covered in [IaC tools](../iac/README.md).

## Fail the job on a security finding

After the deployment, `globalstack check` reports security misconfigurations in the resources that the running emulator holds:

```bash
globalstack check --fail-on medium
```

Each finding has a rule ID, a severity, the resource ID, the property at fault and a fix. `--json` prints the same as JSON. The exit code is `1` when a finding has the chosen severity or a higher one, and `2` when the check could not run. Without `--fail-on`, only `high` findings fail the command. The portal shows the same findings under **Security**.

| Rule | Severity | Reports |
|---|---|---|
| `storage.public-blob-access` | high | A storage account that allows public blob access |
| `storage.shared-key-access` | medium | A storage account that accepts shared keys, which is the default |
| `storage.minimum-tls` | medium | A storage account that accepts a TLS version before 1.2, which is the default |
| `key-vault.purge-protection` | medium | A vault without purge protection, which is the default |
| `key-vault.public-network-access` | medium | A vault that every network can reach, which is the default |
| `key-vault.permission-model` | low | A vault that uses access policies in place of Azure roles, which is the default for a vault created with an API version before 2026-02-01 |
| `app-settings.plain-secret` | high | An app setting or connection string of an App Service or Function App, or a container variable of a Container App or job, that looks like a secret and is not a reference to one. The value is never printed |
| `network.open-management-port` | high | A network security group rule that lets any source reach port 22, 3389, 5985 or 5986, or all ports |
| `database.open-firewall` | high | A SQL, PostgreSQL or MySQL server firewall rule or a Synapse workspace firewall rule that admits every address |
| `resource.not-checked` | high | A resource whose properties have the wrong type, so that the rules cannot read them |

Each resource and each network or firewall rule is judged on its own. A `Deny` rule with a higher priority, or a server with public access turned off, does not remove a finding. Two rules that only together admit every address are not reported.

`app-settings.plain-secret` is a heuristic. It reports known forms of credentials, such as a connection string with a password, any value under the name of a password, and a value that looks generated under the name of a key, token or secret. A short or readable token under such a name is not reported, and neither is a secret under a name that says nothing.

## Stop the emulator and keep its log

The emulator ends with the job. To stop it earlier, or to see its output, add the `stop` action with `if: always()`. It sends `SIGTERM` to the process, waits up to 30 seconds and prints the log in a collapsed group. It never fails the job.

To keep the log as an artifact, upload the file named by `GLOBALSTACK_LOG_FILE`, as the example does. The log can hold resource names and request paths from your deployment.

## Notes

- State is in memory. Each job starts with an empty emulator.
- The emulator binds `127.0.0.1`, so only processes on the runner can reach it. A job container or a service container cannot.
- The action reaches the network only to install the npm package. The emulator makes no outbound connection of its own; see [network behaviour](../security/network-behaviour.md).
- If the identity variables `ARM_*` or `AZURE_*` are already set in the job, the emulator adopts them as its local identity. See [Configuration](../configuration.md#local-identity).
