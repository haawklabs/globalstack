# Tools for a coding agent (MCP)

`globalstack mcp` lets a coding agent use a local emulator through tools: deploy a template, read the resources, see what failed and why, and return to a saved state. It is a [Model Context Protocol](https://modelcontextprotocol.io) server on standard input and output. The client starts it; you do not run it yourself.

## Set it up

Start the emulator with `npx globalstack start`. Then add the server to the configuration of your MCP client, usually a JSON file like this one:

```json
{
  "mcpServers": {
    "globalstack": {
      "command": "npx",
      "args": ["--yes", "--package", "globalstack-azure", "globalstack", "mcp"]
    }
  }
}
```

With a global installation, use `"command": "globalstack"` and `"args": ["mcp"]`.

| Option | Meaning |
|---|---|
| `--read-only` | Offers only the tools that change nothing. Use it for an agent that should look and not touch. |
| `--endpoint <url>` | The management API of the emulator. Default: `GLOBALSTACK_ENDPOINT`, or `http://127.0.0.1:4770`. For an `https` endpoint, set `NODE_EXTRA_CA_CERTS` to the certificate of the emulator. |

The server speaks protocol version `2026-07-28`, in which each request stands alone, and for older clients `2025-11-25`, `2025-06-18`, `2025-03-26` and `2024-11-05`. It serves tools only.

The server runs without an emulator too, and its tools then say that none was reached. It writes its log to standard error.

## Tools

| Tool | Does | With `--read-only` |
|---|---|---|
| `deploy_template` | Deploys a compiled ARM template to a resource group, which it creates when needed, and waits for the result. A failure lists the failed operations. | No |
| `preflight_template` | [Checks a template](iac/arm-templates.md#check-a-template-before-you-deploy-it) without deploying it. `passed` is false when nothing could be checked, and `notChecked` says why. | Yes |
| `list_resources`, `get_resource` | Lists resources by group or type, and reads one | Yes |
| `delete_resource_group` | Deletes a group and everything in it | No |
| `list_recorded_calls` | Lists the [recorded calls](services/README.md#recorded-calls) between resources, newest first | Yes |
| `list_changes` | Lists writes, deletions and actions from the [activity log](services/README.md#activity-log). A deployment is one entry. | Yes |
| `explain_error` | Gives the [cause and fix](troubleshooting.md#look-up-an-error-code) of an Azure error, also without an emulator | Yes |
| `check_security` | Lists [security misconfigurations](ci/github-actions.md#fail-the-job-on-a-security-finding) | Yes |
| `report_policy` | Lists the resources that [break a policy](services/README.md#policy-report) | Yes |
| `save_snapshot`, `restore_snapshot` | Keeps the state under a name, and replaces everything with it. See [Named snapshots](state.md#named-snapshots). | No |
| `list_snapshots` | Lists the snapshots | Yes |

Deployments are incremental and go to a resource group. Compile Bicep first: `az bicep build --file main.bicep --outfile main.json`.

A template and its parameters are given as JSON or as the path of a file. The server reads only regular `.json` files of at most 4 MiB below the folder in which it was started, which the client chooses. It reads no hidden files or folders, and follows no link that leads out of the folder.

When the client cancels a call, the server stops waiting and sends no answer. What the emulator has begun can still go on, such as a deployment or a deletion. `list_changes` and `get_resource` show what became of it.

A result has at most 40,000 characters. A longer one is cut, and its `cut` field says where. The server runs at most 16 calls at once and refuses more.

## What it cannot reach

- **Only this machine.** The endpoint must be `localhost`, an address in `127.0.0.0/8` or `[::1]`, and a name must also resolve to such an address when the connection is made. Another endpoint is refused at the start. No tool takes an endpoint. Redirects are not followed and proxy variables are ignored.
- **Only GlobalStack.** Before each tool call the server checks, without a token, that GlobalStack answers. Each request after that check opens a connection of its own, to this machine only.
- **No real Azure token.** The server reads no Azure sign-in. It sends the public local token, or the one in `GLOBALSTACK_AZURE_ACCESS_TOKEN`. It does not start when that variable holds a signed token of another service. A signed token with the tenant ID of zeros is taken as the emulator's own, without a check of its signature. With another tenant ID, signed tokens of the emulator are refused too. A token without a readable form cannot be recognised, so never put an Azure token there.

## Secrets

No tool asks the emulator for keys. Tools return chosen fields, and values that look like secrets are shown as `********`: app settings, connection strings, everything in a secure output or parameter, values under names such as `password` or `primaryKey`, and text that has the form of a generated key. Recorded calls have no query strings. Names, types and IDs of resources are shown as they are. This is a heuristic: it also hides some harmless values, and it can miss a key or another secret, such as an ordinary word under an ordinary name. Use test data.

Names, tags and messages in the results come from what was deployed. The server tells the client to treat them as data, but it cannot make an agent do so.

## Role checks and evaluations

With [role checks](evaluation/role-checks.md) or the [grader interface](evaluation/grader-interface.md) on, the public local token is not enough. The tools then answer that access is restricted, unless the person who starts the server sets `GLOBALSTACK_AZURE_ACCESS_TOKEN` for it. With the token of a limited identity, the tools can do what its roles allow. Calls, snapshots, preflight, the security check and the policy report are for the administrator.

**Do not give an agent that is being evaluated this server with an administrator or grader token.** It could read the record of calls and change what is graded. `--read-only` does not make that safe.
