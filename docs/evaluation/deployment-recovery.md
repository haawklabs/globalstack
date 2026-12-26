# Deployment recovery boundaries

The local resource-group PUT accepts `onErrorDeployment` for a limited
case. Both the submitted and previous deployments must use Incremental
mode and literal inline network security groups. Parameters, expressions,
nested deployments, linked templates and Complete mode are outside this
path. Use distinct deployment names. The previous deployment must still
exist in the same resource group. Only the live process keeps replay inputs.
Private grader snapshots can retain the inputs when the restore receipt lists
`deployment-recovery`. Disk state and public history omit them. Restarting
from disk cannot reconstruct an earlier template.
While the grader interface is enabled, the newest replay inputs are kept, up to
8 MiB together. An older deployment is then an unavailable target.
An unavailable target returns 501 before any write.

`SpecificDeployment` selects a named successful record. `LastSuccessful`
selects the newest successful record. An unsupported newer success prevents
fallback to an older record. Recovery re-enters deployment validation and
the caller's authorization checks. It creates a separate local deployment
and leaves the original failure and operations visible. The recovery state
is reported on the failed deployment. Recovery starts after every step that
[can still run](../iac/arm-templates.md#when-a-step-fails) has run. Incremental replay preserves omitted
resources. This operation cannot recover deleted application data.

The Azure comparison used an invalid priority of 99 after two successful
writes. Azure rejected the request with InvalidTemplateDeployment before
writing either sibling. The latest configuration survived. This checks
preflight only. Local recovery tests induce a later provider metadata error.
A separate East US comparison used the 2022-09-01 deployment API and
2023-09-01 network API. Two deployments tagged the same detached group
`web` first with `stable` and then with `latest`. A third changed the tag
and created `extra`. Its string output read the provisioning state of
a missing network security group through a same-group resourceId reference.

Azure accepted the PUT with 201. Both writes succeeded, the read failed
and the deployment ended in DeploymentFailed. With SpecificDeployment,
`web` returned to `stable`. With LastSuccessful, it returned to `latest`.
Both retained `extra` and left the missing group absent. The receipt
identified a new successful deployment with a UTC suffix. The regression
checks these fields and operation outcomes, without relying on their order.

In an earlier probe the receipt said Canceled while the new deployment
had succeeded and the resource was restored. In the two follow-up runs
three reads six seconds apart reported Succeeded. The emulator returns
a synchronous outcome. It does not model that discrepancy, intermediate
timing or arbitrary output expressions. Only the string reference form in
the regression is supported for recovery. A local name collision uses a
unique fallback to preserve existing history.

See [Azure deployment recovery](https://learn.microsoft.com/en-us/azure/azure-resource-manager/templates/rollback-on-error).
