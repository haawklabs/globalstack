# Evaluation profiles

An agent under evaluation can normally reach every listener of the emulator and every service behind it. A workload needs a few of them, and any other can stall or stop the process that also holds the grader. A profile serves what one workload needs and refuses everything else before it is evaluated.

## Select one

```bash
GLOBALSTACK_EVALUATION_PROFILE=private-storage npx globalstack start
```

The variable is read at start. Unset, empty or `off` means no profile, and nothing changes. An unknown name stops the start. In the Inspect integration, set the same variable in the environment of the Inspect process. A profile does not need the [grader interface](grader-interface.md). With the grader on, `profile` in the summary and in the seal receipt names it, so state it with a published result.

## What `private-storage` serves

It is made for one workload: repair a deployment of a storage account with private access.

| Part | Served |
|---|---|
| Listeners | The management API and blob storage. The HTTPS listener and the proxy for Azure hostnames work when they are enabled. The proxy forwards to no other host. |
| Read, write and delete | Resource groups, virtual networks and subnets, private endpoints and their DNS zone groups, private DNS zones and their network links, storage accounts, blob containers (the management records), role assignments |
| Deployments | Deploy, validate and read in a resource group, with their operations, also for nested deployments |
| Read only | Subscriptions, tenants, locations, resource providers, resource lists, role definitions, locks, network interfaces, the blob service, private endpoint connections and private link resources of a storage account, the SOA and A records of a private DNS zone, and the status URLs that answers hand out |
| Blob storage | `GET` and `HEAD` |
| Sign-in | The token, discovery and metadata routes of the management API, and its health and certificate routes |

Not served, among others: `listKeys` and the other `list` functions in templates, writing locks, the tags route (tags in a resource body work), what-if, deleting or cancelling a deployment record, deployments at subscription scope (reading them included), provider registration, name checks, and `/_globalstack/state`, `/_globalstack/check`, `/_globalstack/calls`, `/_globalstack/snapshots`, `/_globalstack/preflight` and `/_globalstack/policy/report`, also with `GLOBALSTACK_ALLOW_AGENT_ADMIN=1`. So the commands that use them, such as `globalstack state` and `globalstack check`, do not work under a profile.

## What a refusal looks like

The answer is `501` with the code `GlobalStackNotInEvaluationProfile`. The message says that the request is not available in this environment, names the profile, and says that it is not an Azure policy, permission or quota. Storage hosts answer in XML with the same code. The [activity log](grader-interface.md#get-graderv1activity) records the request as any other. A listener outside the profile does not open.

A virtual network with peerings in its own body is refused when it is written, as a peering resource is. In a deployment that step fails.

A template is checked before any of it is evaluated, nested deployments included. If one resource type is outside the profile, the whole request is refused and no resource and no deployment record is stored. Two cases are stricter than Azure:

- a resource is refused also when its `condition` is false,
- a resource type written as an expression is refused, whatever it evaluates to.

## Setup and grading

The storage preparation route requires the private storage profile. A reset or a restore keeps the profile. Setup requests to the management API are, so a task can seed only what the profile serves.

For the storage task the grader also [puts one blob](grader-interface.md#storage-reads-of-a-prepared-run) into the container before the agent starts. The agent can read blobs as the profile allows and cannot write them. The tokens and the read origins of the grader exist only in the copy that it reads at the seal.

A state directory is loaded as it is. If it holds resources outside the profile, such as policy assignments, they stay in effect.

## What it does not protect against

The check for `list` functions reads the bracketed expressions of a template. The emulator also evaluates some text without brackets, such as a value that starts with `listKeys(`, and the check does not see that. Do not treat account keys as secret from the agent: the emulator derives them from the resource ID. A write to blob storage is refused also with a valid key.

A profile makes excluded services unreachable. It does not make the served ones safe: a template with expressions that grow very large, large tags, or a large stored state can still stall or stop the process. Treat that as an [infrastructure failure](threat-model.md#what-a-result-means).
