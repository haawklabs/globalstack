# ARM templates

ARM templates in JSON are the format the management API accepts directly. No extra tool is needed.

## Deploy with curl

[Getting started](../getting-started.md#deploy-your-own-template) has a complete example. In short:

```bash
export GS=http://127.0.0.1:4770
export SUB=00000000-0000-0000-0000-000000000000
export TOKEN=globalstack-local-token

curl -s -X PUT "$GS/subscriptions/$SUB/resourcegroups/rg-example/providers/Microsoft.Resources/deployments/example?api-version=2021-04-01" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  --data @deployment.json
```

`deployment.json` holds `{"properties": {"mode": "Incremental", "template": {...}, "parameters": {...}}}`.

Both deployment scopes used in the tests work:

| Scope | URL |
|---|---|
| Resource group | `/subscriptions/{sub}/resourcegroups/{group}/providers/Microsoft.Resources/deployments/{name}` |
| Subscription | `/subscriptions/{sub}/providers/Microsoft.Resources/deployments/{name}` |

For a subscription-scope deployment, put a `location` next to `properties` in the request body, as Azure requires. Its template can create resource groups and nested deployments into them.

## What to expect

- The deployment completes inside the `PUT` request. The response already has `"provisioningState": "Succeeded"` and the outputs.
- The response has an extra `globalstackDeploymentSteps` array. Azure does not return it.
- Template parameters that fall back to a default are listed in the response with the evaluated default as `value`. Secure parameters are listed without a value.
- A resource type that GlobalStack does not emulate fails the deployment with `GlobalStackResourceTypeNotEmulated`.
- Template functions seen working in the checked examples: `parameters`, `resourceGroup`, `subscription`, `resourceId`, `subscriptionResourceId`, `extensionResourceId`, `reference`, `format` and `concat`. Other functions are not yet verified on this page.

## When a step fails

A deployment goes on after a failed step:

- Every step whose dependencies succeeded still runs, also one that becomes ready later. Resources that were written stay.
- A step that depends on a failed step does not run and has no entry in the deployment operations. Neither does what depends on that step in turn.
- The deployment ends `Failed` with `DeploymentFailed`, and its outputs are not evaluated.

This is recorded from Azure for one template in one region, on 2026-12-26, with one failed step in each of two deployments: `fixtures/azure-scenario-captures/deployment-failed-steps.json`. The rest is not recorded and is a choice of the emulator:

- Steps run one at a time. When several fail, the deployment names the first one that failed here. The operations list has them all.
- A parent resource and a resource group count as a dependency of what is inside them. `reference()` counts when it gives the name of a resource in the template, not when it gives an ID.
- A step after a failure whose expressions cannot be evaluated, for example because it reads a resource that was never written, does not run and has no operation. Without an earlier failure such an error fails the request, as before.
- In a nested deployment the same rule holds for each step. Whatever depends on the nested deployment waits for all of it, so one failed step inside holds it back.
- A failed copy holds back what depends on the loop, not the other copies. Serial copy loops are refused.
- A dependency whose condition is false counts as done.
- Something GlobalStack does not have ends the deployment at once and fails the request, also after another failure.

A template that is refused before the first write saves nothing. Complete mode is refused, so no deployment deletes a resource, failed or not. [Rollback on error](../evaluation/deployment-recovery.md) starts after the last step that can run.

## Runner

The `azure-arm-json` runner uses the image `ghcr.io/haawklabs/globalstack/azure-arm-json:local`, which contains the Azure CLI. It deploys the template at subscription scope with `az rest`.

Project layout:

```text
my-project/
  metadata.json                      optional
  lib/azuredeploy.json               subscription-scope template
  lib/azuredeploy.parameters.json    must set resourceGroupName, starting with rg-
```

```bash
LOCAL_TASK_PATH=/absolute/path/to/my-project \
  npm run smoke:platform-runners -- --platform=azure-arm-json
```

See [IaC tools](README.md) for how runners work. The ARM template runner was not part of the beta run, so running it with your own project is not yet verified. The ARM template path through direct requests is the one covered by CI (`npm run demo`).

## Previewing a deployment

POST to the resource group deployment's `/whatIf` endpoint with API version
`2022-09-01` or `2025-04-01`. Poll the returned Location for the result.
A preview writes neither resources nor deployment history.

The local preview covers incremental creation of empty network security groups
and user-assigned identities in an empty group. Both `ResourceIdOnly` and
`FullResourcePayloads` are available. Secure parameters, existing resources
and complete mode are outside this subset. With ARM authorization enabled,
only an owner can preview. Results are held in memory for five minutes, up to
128 per server, and disappear when the group is deleted.
