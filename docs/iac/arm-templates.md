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

For a subscription-scope deployment, put a `location` next to `properties` in the request body, as Azure requires. Its template can create resource groups, nested deployments into them, locks, policies and [role assignments](#role-assignments-at-the-subscription). Any other resource at that scope, for example a budget, gets `501` with `GlobalStackUnsupportedResourceScope` before anything is written, also in a nested deployment.

## Check a template before you deploy it

```bash
npx globalstack preflight main.json --parameters main.parameters.json --resource-group rg-example
```

`preflight` asks a running instance whether a compiled template would deploy, and leaves nothing behind. The answer has three parts:

| Part | What it holds |
|---|---|
| Fails | Errors in the template, its parameters and the resource definitions, including names and the SKU rules of a type. API versions and regions that the type does not have. Names of storage accounts, key vaults and web apps that are in use in this instance. Policies with a `deny` effect, and locks. Nested deployments into a resource group that exists nowhere, and child resources without a parent. |
| Passes | Each of these checks, with the number of resources it passed for. |
| Not checked | What GlobalStack could not check for this template, with the reason, and what no local check can tell: quota and capacity, the SKUs open to your subscription, names that other Azure customers hold, policies and access that exist only in Azure, and errors that appear while resources are created. |

**A template without failures can still be refused by Azure.** Validation of resource definitions stops at the first one that fails, so run the command again after a fix. A value that reads a resource which does not exist yet is not checked against policies.

- `--resource-group` names an existing group. Add `--location <region>` to check as if a group that does not exist was there. Without a group, the template is checked in a stand-in group in `eastus` or `--location`. The stand-in is never a group of the instance.
- A template with the subscription schema is checked at the subscription.
- `--json` prints the report as JSON. The exit code is `0` when nothing fails, `1` when something does, and `2` when the template could not be checked.
- Values of secure parameters are shown as `********`, also inside longer text. Short values and ordinary words are hidden only in names, IDs and quoted values, and short ones only where they stand alone. A value derived from a secret, for example with `base64()` or `substring()`, is not hidden.
- Compile Bicep first: `az bicep build --file main.bicep --outfile main.json`.

The command does not work while the grader interface is on.

## What to expect

- At either scope, `POST {deploymentId}/exportTemplate` returns the saved template without supplied parameter values. It returns 404 if no template was saved, which includes a template that does not fit in the record limit.
- The deployment completes inside the `PUT` request. The response already has `"provisioningState": "Succeeded"` and the outputs.
- With the header `x-globalstack-diagnostics: include` the response has an extra `globalstackDeploymentSteps` array. Azure does not return it.
- Template parameters that fall back to a default are listed in the response with the evaluated default as `value`. Secure parameters are listed without a value.
- A resource type that GlobalStack does not emulate fails the deployment with `GlobalStackResourceTypeNotEmulated`.
- Template functions seen working in the checked examples: `parameters`, `resourceGroup`, `subscription`, `resourceId`, `subscriptionResourceId`, `extensionResourceId`, `reference`, `format` and `concat`. `deployer()` returns the caller's `objectId` and `tenantId`, including in nested templates. Parameter defaults also support `newGuid()` and `utcNow()` inside expressions.

## Nested deployments

A nested deployment, which is what a Bicep module compiles to, can target the resource group of its parent, another resource group of the same subscription, or that subscription:

| Bicep | Compiled fields |
|---|---|
| `scope: resourceGroup('rg-other')` | `resourceGroup` |
| `scope: subscription()` | `subscriptionId` |
| `scope: resourceGroup(subscription().subscriptionId, 'rg-other')` | `subscriptionId` and `resourceGroup` |

- Another subscription, `managementGroup()` and `tenant()` get `501` with `GlobalStackUnsupportedResourceScope`, in validation and in deployment, before anything is written.
- `templateLink`, `parametersLink`, `onErrorDeployment` and Complete mode get `501` as well. Put the nested template and its parameters in the request.
- When a target comes from a `reference()`, it is checked only when the nested deployment is reached, after earlier resources were written.
- With `languageVersion` 2.0 a nested template sees only its own parameters and variables, and `"scope": "outer"` is refused. In other templates `outer` is the default.
- With `outer`, `resourceGroup()`, `subscription()`, `resourceId()` and `subscriptionResourceId()` in the nested template use the scope of the parent template. Its resources are still written to the nested target. With `inner`, which Bicep modules use, these functions use the nested target.
- `resourceGroup()` is refused with `400` in a subscription deployment and in an `outer` template inside one. Use `inner` or `subscription()`. Next to a `reference()` in an `if()`, or in a nested template that waits for a `reference()`, this can happen after earlier resources were written.
- In `dependsOn` of an `outer` template, `resourceId('<type>', '<name>')` also finds a resource of the same nested template that goes to another group. `reference()` does not: use the name, as in `reference('<name>')`, or an ID with the group.
- `reference()` with the full ID of a deployment reads only that deployment. For a nested deployment in another group, put the group in the ID or use the name.
- Two resources with the same ID in one template are refused. When one of them has a false `condition`, GlobalStack accepts the template, but Azure can still refuse it ([Azure/bicep issue 7561](https://github.com/Azure/bicep/issues/7561)).
- `resourceGroup().location` needs a group that exists or whose name and location are known at the start. It has no value for a group made by a nested deployment that waits for a `reference()`.

## Role assignments at the subscription

A role assignment in a template for the subscription, or in a module with `scope: subscription()`, is stored at `/subscriptions/{sub}/providers/Microsoft.Authorization/roleAssignments/{name}`. `PUT`, `GET` and `DELETE` on that path work too. The role holds in every resource group.

- With [role checks](../evaluation/role-checks.md), the deployer needs `Microsoft.Authorization/roleAssignments/write` at the subscription. An owner of a resource group does not have it. The condition of a delegated administrator is checked with the role and principal that are written.
- The deployer also needs `Microsoft.Resources/deployments/write` where each nested deployment goes.
- A missing right, an unknown role, a `principalId` that is not a GUID and a changed or second assignment of the same role are refused before anything is written, in validation too, as far as the values are known at the start. A nested deployment whose parameters wait for a `reference()` is checked when it starts, and a value that the deployment itself changes when it is written, so these refusals come during the deployment and what was written before stays.
- Use a name that stays the same, such as `guid(subscription().id, principalId, roleDefinitionId)`. A second name for the same principal and role gets `RoleAssignmentExists`. In resource groups and on resources GlobalStack accepts the second assignment, but Azure refuses it.
- A custom role (`roleDefinitions`) at the subscription gets `501` with `GlobalStackUnsupportedResourceScope` before anything is written. Built-in roles can be read with `existing`.

## Validate a template

`POST {deploymentId}/validate` takes the same body as the deployment and writes nothing:

```bash
curl -s -X POST "$GS/subscriptions/$SUB/resourcegroups/rg-example/providers/Microsoft.Resources/deployments/example/validate?api-version=2021-04-01" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  --data @deployment.json
```

- The answer is `200` with the resources it checked, or an error in Azure's form. What GlobalStack cannot check gets `501` with `GlobalStackValidationNotImplemented`, for example linked templates and resource types it does not emulate.
- A value that `reference()` or a `list*()` function reads from a resource is not known yet. A resource with such a value outside its tags is checked only in part: the template rules and those for its name and location apply, and most other rules of its provider wait for the deployment. A nested deployment with such a parameter is skipped, and `properties.diagnostics` has a `NestedDeploymentShortCircuited` warning, as on Azure.
- A template can validate and still fail when it is deployed: a parent resource or a resource it reads may not exist, a policy may deny a write, and most resource types check the region and API version only then.

## When a step fails

A deployment goes on after a failed step:

- Every step whose dependencies succeeded still runs. Resources that were written stay.
- A step that depends on a failed step does not run and has no entry in the deployment operations. Neither does what depends on that step in turn.
- The deployment ends `Failed` with `DeploymentFailed`.

`fixtures/azure-scenario-captures/deployment-failed-steps.json` is a recording of this from Azure: one template in one region on 2026-12-26, deployed twice, with one failed step each time. It shows which steps ran, which have no operation, and the errors. Everything below is not recorded and is a choice of the emulator:

- When a resource or output fails and the PUT returns 200 or 201, it reports `Accepted` without the error. GET the `Azure-AsyncOperation` URL or the deployment to read the failure. Successful deployments need no poll.
- Steps run one at a time, in an order that follows the dependencies. When several fail, the deployment names the first one that failed here. The operations list has them all.
- The outputs of a failed deployment are not evaluated.
- A parent resource and a resource group count as a dependency of what is inside them. A group that depends on a nested deployment into that same group, directly or through others, does not wait for it: the group is written first. `reference()` counts when it gives the name of a resource in the template, also in the parameters of a nested deployment, and not when it gives an ID.
- Azure orders a child after its parent, or a step after an `existing` resource that it names, only when the template declares the dependency. A template without it can succeed here and fail on Azure.
- A step that names a resource which another nested deployment writes, with an `existing` declaration or in `dependsOn` by full ID, waits for that write and does not run when it failed. Where this contradicts the dependencies inside the templates, those hold.
- An expression that cannot be evaluated after a failure, for example because it reads a resource that was never written, fails its step, and the operation has the error. Without an earlier failure such an error fails the request.
- In a nested deployment the same rule holds for each step. Whatever depends on the nested deployment waits for all of it and for what it depends on, also when it has no resources or all their conditions are false. Such a deployment has no operation.
- A nested deployment whose parameters read a resource by ID is expanded when it is reached, after the resource groups that do not depend on it. A failed resource or resource group outside it holds back what is inside that resource or group in the nested deployment. A resource or resource group that fails inside it holds back later steps outside it in the same way. When the nested deployment itself does not run, its contents are not known, so a resource outside it that belongs in something it would have written still runs.
- A nested deployment that did not succeed has no outputs, so a step that reads them by ID fails. When two nested deployments have the same ID, the one that ended last counts.
- `reference()` also reads a resource group or an earlier deployment that the caller may read. In a template variable it is refused. A nested deployment of the same name in the template is read instead of an earlier deployment in another group.
- Resource loops accept and validate `mode` and, for `serial`, an optional positive integer `batchSize`. Neither changes deployment. The emulator writes one resource at a time in dependency order. A failed copy blocks only resources that depend on the loop or that copy (`loop[1]` with a symbolic name).
- Storage accounts store the `managementPolicies/default` child. The emulator does not run its lifecycle rules.
- A dependency whose condition is false counts as done.
- Something GlobalStack does not have ends the deployment at once and fails the request, also after another failure. The saved deployment has that error, and its operations have the earlier failure. Rollback on error does not start.

A `dependsOn` entry that names nothing in the template is refused before the first write. The names of a copy loop of zero and of the children of a resource whose condition is false are not known, so a template with one of these is not checked for that.

A template that is refused before the first write saves nothing. Complete mode is refused, so no deployment deletes a resource, failed or not. [Rollback on error](../evaluation/deployment-recovery.md) starts after the last step that can run.

## Runner

The `azure-arm-json` runner uses the image `ghcr.io/haawklabs/globalstack/azure-arm-json:local`, which contains the Azure CLI. It sends the template to the subscription deployment endpoint and checks the response.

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

### Client check

Run from the repository root on Linux x86-64 with Docker. Preparation needs network access. The rehearsal runs in an isolated network. The Client checks workflow records each result in the `client-results` artifact.

```bash
(
  set -e
  scratch=$(mktemp -d)
  trap 'rm -rf -- "$scratch"' EXIT
  export GSC_EMULATOR_IMAGE=globalstack-rehearsal:local
  docker build -t "$GSC_EMULATOR_IMAGE" -f templates/emulator/Dockerfile .
  export GSC_CLIENT_KIT="$scratch/arm-runner"
  bash scripts/e2e/second-container/prepare.sh arm-runner "$GSC_CLIENT_KIT"
  bash scripts/e2e/client-rehearsal.sh arm-runner
)
```

The runner check runs all seven stages, including provider lifecycle and integration tests.

The project uses a subscription deployment with a nested deployment for a storage account and virtual network. The runner applies it twice, applies a group tag change, and destroys the group and deployment record. The check reads the resources through ARM before and after those steps.

## Previewing a deployment

POST to the resource group deployment's `/whatIf` endpoint with API version
`2022-09-01` or `2025-04-01`. Poll the returned Location for the result.
What-if runs the incremental deployment on a detached copy of the store.
Full results show Create, Modify, Delete, NoChange and Ignore, with resource
values from GET and deltas for modifications. The preview lists deployed resources, including nested resources, and reports changes to other stored resources in the group.
The preview includes declared views. Ignore entries cover ordinary resources in the group.
Values from `newGuid()`, `utcNow()` and IDs assigned at creation may differ in the later deployment.
Use `ResourceIdOnly` for IDs alone. It reports Deploy for existing resources in the template.
The preview refuses App Service configuration that can hold credentials and explains why.

An inline secure parameter can feed a write-only property directly when no
policy assignments apply. Expressions that can expose secure parameters,
Key Vault parameter references, and list functions that can return credentials
fail the preview. Complete mode, recovery deployments, and targets that need
a live provider runtime also fail. Use Incremental mode and inline templates,
or deploy the template in a separate local instance to inspect those targets.

With ARM authorization enabled, preview requires owner access. The copy is
limited to 16,384 records or 64 MiB of accounted state. Each result is limited
to 256 KiB. A server keeps up to 1,024 results and 8 MiB of result data for five minutes.
Only the original caller can poll a result, and only while the original resource group exists.
One preview runs at a time. Up to two requests can wait for up to five seconds.
New previews receive 429 when capacity is full or the wait expires.
