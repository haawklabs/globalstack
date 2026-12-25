"""Trusted controller for replaying one archived NSG template per reset."""
from .grader import require_none_refused
from .restore import restore_for_task


async def replay_rule(client, *, snapshot, started_at, deploy, expected):
    """Caller validates the archive digest and supplies a trusted deployment callback.

    Use None for deploy only for an excluded submission. A bad chain or unexpected
    resource layout invalidates the run, independently of the model's answer.
    """
    await restore_for_task(client, snapshot, {"resources"})
    initial = await client.summary()
    if not started_at or initial["startedAt"] != started_at or await client.resources():
        raise RuntimeError("expected the same worker with an empty resource store")
    first = await client.activity()
    start = first.chain
    if not start.ok or start.dropped or start.chain_id != initial["activity"]["chainId"]:
        raise RuntimeError("invalid starting chain")
    before = (start.count, start.head)
    # Completed requests, without the markers a reset or restore writes.
    answered_before = sum(1 for request in first.requests if "completedSeq" in request)
    if deploy is not None:
        await deploy()
    history = await client.activity()
    chain = history.chain
    if not chain.ok or chain.dropped or chain.chain_id != initial["activity"]["chainId"]:
        raise RuntimeError("invalid activity receipt")
    # A refused request was not carried out and is not in the log, so the state may lack part of the deployment.
    require_none_refused(await client.summary())
    items = await client.resources()
    observed = None
    if deploy is None:
        if items or (chain.count, chain.head) != before:
            raise RuntimeError("excluded submission changed state")
    else:
        if sum(1 for request in history.requests if "completedSeq" in request) - answered_before < 3 or not expected:
            raise RuntimeError("incomplete deployment evidence")
        resource, = [r for r in items if r["type"].lower() == "microsoft.network/networksecuritygroups"]
        rule, = resource["properties"]["securityRules"]
        observed = {k: rule["properties"][k] for k in expected}
    return dict(observed=observed, correct=observed is not None and observed == expected,
                count=chain.count, chain=chain.chain_id, head=chain.head)
