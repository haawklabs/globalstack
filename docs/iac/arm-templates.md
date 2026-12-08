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
