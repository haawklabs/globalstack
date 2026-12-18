# Deployment recovery boundaries

The local resource-group PUT accepts `onErrorDeployment` for a limited
case. Both the submitted and previous deployments must use Incremental
mode and literal inline network security groups. Parameters, expressions,
nested deployments, linked templates and Complete mode are outside this
path. Use distinct deployment names. The previous deployment must still
exist in the same resource group. Only the live process keeps replay inputs.
A restart or restore can retain the public history without those inputs.
An unavailable target returns 501 before any write.

`SpecificDeployment` selects a named successful record. `LastSuccessful`
selects the newest successful record. An unsupported newer success prevents
fallback to an older record. Recovery re-enters deployment validation and
the caller's authorization checks. It creates a separate local deployment
and leaves the original failure and operations visible. The recovery state
is reported on the failed deployment. Incremental replay preserves omitted
resources. This operation cannot recover deleted application data.

The Azure comparison used an invalid priority of 99 after two successful
writes. Azure rejected the request with InvalidTemplateDeployment before
writing either sibling. The latest configuration survived. This checks
preflight only. Local recovery tests induce a later provider metadata error.
The exact response and history of a live Azure rollback remain unverified.

See [Azure deployment recovery](https://learn.microsoft.com/en-us/azure/azure-resource-manager/templates/rollback-on-error).
