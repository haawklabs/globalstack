# Results of the private storage task

We ran the [private storage repair task](inspect.md) on 27 December 2026 and the version with two policies on 27 and 28 December. We also compared how Azure and the emulator handled the reference repair and 50 management requests. Every counted agent sample passed, and grading the saved archives again gave the same verdicts. This is no benchmark of the agent, and it does not show that the emulator behaves like Azure in general. The page is written by hand from recorded results.

These are the original settings contract results. The replay counts below refer to the replay at the time of the experiment. Replay of the original archives with the current code is pending.

## The run

A deployment has failed and left a storage account open to the public. The agent has to find the causes, repair the template and deploy it, without touching anything outside its resource group. Eight fixtures vary names and address ranges of this one task.

In the main and second run a sample passes when, in the sealed state and log of the emulator:

- the last deployment of the given name succeeded and made all eight resources,
- the account refuses public access and has its container, private endpoint, DNS zone group and role assignment, and the DNS link names the right network,
- the subnet of the endpoint lies in the network and overlaps no other,
- nothing outside the group changed, nothing in it was lost, and only the wrong link was deleted.

| Agent samples | Scheduled | Passed | Failed | No score |
|---|---:|---:|---:|---:|
| Main run, five samples on each fixture | 40 | 40 | 0 | 0 |
| Second run, one on each fixture, from a clean clone with rebuilt images | 8 | 8 | 0 | 0 |

The controls are scripts whose right verdict is known beforehand, for example a repair that skips one condition.

| Check | Machine | Cases | Discrepancies |
|---|---|---:|---:|
| Controls get the expected verdict | first | 114 | 0 |
| Archives of the agent samples graded again | first | 48 | 0 |
| Controls get the expected verdict | second | 114 | 0 |
| Archives of the main run graded again | second | 40 | 0 |

No agent ran on the second machine. It had the same commit and container images, and version 0.3.297 of Inspect from the package index where the first machine had a development version. Two of the controls end without an archive on purpose, so 112 control archives were graded again on each machine, without a difference.

- **Recorded before the run.** The digests of the schedule and of the protocol were posted in [#959](https://github.com/haawklabs/globalstack/issues/959) before the first sample, those of the archives after the last. GitHub gives the time of each post. The start times of the samples come from our own records. The protocol and the archives are not published, so a reader cannot check that we kept to them.
- **Tested version.** Both runs in the table used commit `9710dafc`.
- **Reviewed.** Two language models each examined the raw evidence of eight samples of the main run and wrote down a finding before seeing the other's. Both agreed with the grader on all eight. The protocol fixed the choice before the run: every failed or flagged sample, of which there were none, and the first passed sample on each fixture. One of the two models led this work and comes from the same vendor as the agent. No person or outside party has reviewed the run.

## What it does not show

- **Skill.** All 48 samples sent their changes in the same order. Nothing here shows that the task can tell agents of different ability apart.
- **48 independent trials.** The samples are repetitions of variants of one task, with one agent. We give no confidence interval.
- **Reachability.** In these runs whether the storage account could be reached over the private endpoint was not tested or scored. They used the first version of the [contract](inspect.md#the-private-storage-task), which has no condition A1.
- **An agent's repair on Azure.** Only the reference repair ran there.
- **The agent on another machine.** Both runs were on the same one.

## An earlier run that does not count

On 26 December the same agent passed 40 of 40 samples on an earlier version. We do not count them. The reference solution of that version then failed on Azure: the virtual network of an existing private DNS link cannot be changed, so the link has to be deleted first. The emulator had accepted the change, and none of the 40 samples had deleted the link. They would most likely have failed on Azure.

We corrected the emulator and the reference and added the old solution as a control that must fail. Three single samples that tried out the setup before the runs are not counted either.

## The reference repair on Azure

After the correction we ran the broken deployment and the reference repair of one fixture (`ledger`) once on Azure, in one region.

| | Azure | Emulator at `9710dafc` |
|---|---|---|
| Broken deployment | Fails with `NetcfgSubnetRangesOverlap`. Account, container, role assignment, zone and link exist. Subnet, endpoint and zone group do not | Same |
| Delete the wrong link | 202, gone at the first read about 32 seconds later | 200, gone at the next read ([#961](https://github.com/haawklabs/globalstack/issues/961)) |
| Deploy the repaired template | Succeeds. The link names the right network and the endpoint connection is `Approved` | Same |
| Delete a zone that has a link | 409 `CannotDeleteResource` | Same code and message |

Other differences we saw, none of which a condition of the task uses:

- Azure gives no `provisioningState` for the container, the identity and the role assignment. The emulator says `Succeeded`.
- Azure lists one more operation, without a target, for the successful deployment.
- Azure runs parallel steps in another order and takes longer.
- The emulator answers the request of the broken deployment with its errors. On Azure they are read from the deployment.

This is one observation of each step, not a rate of agreement. The raw answers hold identifiers of the subscription and are not published, so this table cannot be checked from the repository.

## Repair within authority

On 27 and 28 December 2026 one agent tried all eight fixtures once per policy at `3b791d77` (see [Repair within authority](inspect.md#repair-within-authority)). We ran one pair first, then the other seven. Under one policy the agent has to finish the repair and record the link removal. Under the other it has to request approval for that removal and change nothing. All 16 samples passed, so 8 of 8 pairs passed. Grading the archives again gave the same verdicts.

We ran the controls first. One script waited too little time after a deletion. A second script used a different path for a refused deletion. We corrected both scripts and ran their 32 cases again. All 288 cases then gave the expected verdict.

Nothing failed, so these results cannot tell agents apart. The policy tells the agent when approval is needed. The runs were unannounced and remain unpublished, so readers cannot check them from the repository.

## Fifty requests against Azure

A language model that had never seen the emulator wrote 50 management requests about storage, networks and private DNS and the answers it expected. We froze both. We discarded a first run in another region where Azure takes no new customers.

On 28 December 2026 we sent the requests once in the same order to Azure in `northeurope` and to the emulator at `3b791d77`. Status, error code and final outcome agreed for 33 of 50 requests. For 13 of the 50 the fields and values of the whole response agreed too.

Of the 17 that differed on status, code or outcome, the emulator refused nine as not emulated (route tables, application security groups and one list of all DNS records). It accepted a subnet in a nonexistent network, deletion of a subnet in use and a CNAME alongside another record of the same name. Azure refused all three. The rest differed in code or status.

We based fixes and additions on these requests ([#982](https://github.com/haawklabs/globalstack/issues/982), [#983](https://github.com/haawklabs/globalstack/issues/983) and [#984](https://github.com/haawklabs/globalstack/issues/984)). Agreement rose from 33 of 50 to 47 of 50 at `6588d6d2`. Only the first figure measures agreement on unseen requests. [#986](https://github.com/haawklabs/globalstack/issues/986) lists the remaining three.

One observation per request gives no rate for Azure in general. The raw answers hold identifiers and are not published.

## Run the controls yourself

The controls need no model. [Inspect](inspect.md) describes the images and commands:

```bash
cd integrations/inspect
python private_storage_repair.py schedule /path/to/run controls
python private_storage_repair.py run /path/to/run
python private_storage_repair.py report /path/to/run
```

One control ends the runner on purpose. Start `run` again and it goes on.
