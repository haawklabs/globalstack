# Private storage repair: recorded run with GlobalStack 0.1.10

One run of the [private storage repair task](../../../docs/evaluation/inspect.md#the-private-storage-task): 48 scheduled samples, six on each of eight fixtures, with one agent. The [results page](../../../docs/evaluation/private-storage-results.md) says what the run shows and what it does not.

## Check it

From the root of the repository, with Python 3.12 and nothing else installed:

```bash
cd integrations/inspect
python3 -B -m globalstack_inspect.private_storage_publication verify ../../experiments/private-storage/0.1.10
```

```text
Scheduled 48, passed 48, failed 0, unscored 0
Regraded 48 archives, 0 differences
Checksums and published totals verified
```

Any difference gives a nonzero exit code. The verifier needs no Docker, Azure account, model or key, and opens no connection. It grades each archive with the grader of the checkout you run it from. A later change to the grader that changes a verdict makes this check fail.

The verifier holds the SHA-256 of `SHA256SUMS`, outside this folder. So a changed, added or removed file fails, also when the checksum list and the totals were made again to match. To check only the file digests, run `sha256sum -c SHA256SUMS` here.

This shows that you have the record we published and that our grader gives its verdicts. It does not show that the run happened as recorded: we made the record ourselves and nothing in it is signed.

With Inspect installed, `python3 -B private_storage_repair.py regrade ../../experiments/private-storage/0.1.10/runs/run-01` grades the run again on its own.

## Files

| File | Holds |
|---|---|
| `runs/run-01/manifest.json` | The schedule and what was frozen before the first sample: commit, source digests (digest, then path), image IDs, limits |
| `runs/run-01/attempts/NAME.start.json` | When a sample started, and the digest of the manifest |
| `runs/run-01/attempts/NAME.end.json` | Outcome, each condition, fault reports, times and the digest of the archive |
| `runs/run-01/evidence/NAME.json.gz` | What the grade was computed from: baseline, receipt, resources and activity log |
| `results.json` | Totals, computed from the records |
| `usage.json` | Times and token counts for each sample, and their sums |
| `SHA256SUMS` | The SHA-256 of every other file |

## What was changed

This record was made from a private run and checked for private content: the manifest and the records hold only named fields of the originals, so their digests differ, and this is what was withheld or changed:

- Names of models, providers and programs are withheld. `Agent A` is the agent and `Configuration 1` is the one model configuration it asked for and was served. We keep the mapping private.
- Left out: paths of logs and of the agent file, the declared program and the digests of its files, the address of a model provider, and installed packages other than Inspect.
- Added: the reviewed `modelSettings` and what the agent declares.
- The archives are the original compressed files, byte for byte. We read every one of them: they hold only the made-up names, ranges and IDs of the task and random IDs of the emulator. So no seal was rewritten.

Readers cannot check how we made this record from the private originals. The agent's own source, the prompts it adds and the raw logs are not published.

## The agent

`Agent A` is an external agent program, not the default `react` agent of Inspect. It had one tool, a shell in the agent's container. The program adds its own instructions to the prompt of the task, such as the working folder and the date. One answer could hold 32,000 tokens and the context 200,000. The run had the limits of the task: 20 minutes, which include the setup, 60 turns and 500,000 tokens.

## Measurements

- `elapsedSeconds` is the time from the recorded start of a sample to its end, setup and grading included.
- `modelSeconds` is the time in model calls. No sample recorded a retry. Retries inside the model service are not recorded.
- `modelCalls` counts the answers in the evaluation log.
- `inputTokens` is the input that no cache held. `cachedInputTokens` was read from the cache and `cacheWriteTokens` written to it. `totalTokens` is those three and `outputTokens`.
- `reasoningTokens` is part of `outputTokens`. It comes from the log of the agent program.
- The token counts come from the logs of our own runs. The archives cannot confirm them.
- The runs were made with a subscription, so there is no invoice and no cost is given.
