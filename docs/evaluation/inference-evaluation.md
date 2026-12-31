# Inference evaluation

Use this page to run an evaluation suite that was written for Azure OpenAI against GlobalStack. Only the endpoint and the key change. The run is free and needs no Azure account. With scripted answers it also needs no model and no network, and the result repeats as long as the [order of the answers](#write-a-script-for-your-suite) does.

Use it to test the suite itself: the prompts, the assertions, the pass rates, the retries and the exit code of the CI job.

**A local score says nothing about the quality of an Azure model.** Scripted answers are texts from a file. A local model is another model than the one in Azure. To judge an Azure model, run the suite against Azure.

Two tools are checked in CI, with these versions:

| Tool | Version | Files |
|---|---|---|
| promptfoo | 0.128.0 | `integrations/inference/promptfoo/` |
| Azure AI evaluation SDK for Python | `azure-ai-evaluation` 1.18.12 with `openai` 3.77.0 | `integrations/inference/azure-ai-evaluation/` |

Each folder has a suite that passes, a suite in which one answer is wrong, a file with [scripted answers](../configuration.md#scripted-answers) and `check.mjs`, which runs everything.

## Run the checks

Run these from a checkout of the repository, after `npm ci`. Install the tools outside of it:

```bash
npm install --prefix ../promptfoo-tool promptfoo@0.128.0
node integrations/inference/promptfoo/check.mjs ../promptfoo-tool/node_modules/.bin/promptfoo

python3 -m venv ../sdk-tool
../sdk-tool/bin/python -m pip install azure-ai-evaluation==1.18.12 openai==3.77.0
node integrations/inference/azure-ai-evaluation/check.mjs ../sdk-tool/bin/python
```

A check starts its own emulator on free ports, creates the account and the deployments, runs the tool and stops the emulator. It fails unless all of this holds:

- The passing suite passes, twice, with the same results.
- The other suite fails for the wrong answer and for nothing else.
- The tool sends exactly the expected requests, and every answer has the header `x-globalstack-backend: script`.
- One question gets a `429` first, and the tool asks it again.
- A request that no rule matches gets `404 GlobalStackCassetteMiss`, so no model server stands behind the script.
- The tool made no direct connection to another host. Its proxy settings point to a closed local port.

A missing tool is a failure, not a skip. `GLOBALSTACK_CHECK_ROOT` names another checkout whose emulator the checks start.

## Run a suite yourself

Start the emulator with the script of the suite:

```bash
GLOBALSTACK_OPENAI_SCRIPT=integrations/inference/promptfoo/script.json node bin/globalstack.mjs start
```

In a second shell, create the account and the deployments and read the key:

```bash
group=http://127.0.0.1:4770/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/evaluation
account=$group/providers/Microsoft.CognitiveServices/accounts/evalsuite
arm() {
  curl --fail --silent --show-error -X "$1" "$2" -H 'authorization: Bearer globalstack-local-token' \
    -H 'content-type: application/json' -d "$3"
}
deploy() {
  arm PUT "$account/deployments/$1?api-version=2024-10-01" '{"sku":{"name":"Standard","capacity":100},
    "properties":{"model":{"format":"OpenAI","name":"'"$2"'","version":"'"$3"'"}}}'
}
arm PUT "$group?api-version=2024-03-01" '{"location":"swedencentral"}'
arm PUT "$account?api-version=2024-10-01" '{"location":"swedencentral","kind":"OpenAI","sku":{"name":"S0"},
  "properties":{"customSubDomainName":"evalsuite"}}'
deploy support-chat gpt-4.1-mini 2025-04-14
deploy judge gpt-4.1-mini 2025-04-14
deploy embeddings text-embedding-3-small 1
key=$(arm POST "$account/listKeys?api-version=2024-10-01" '{}' | node -p 'JSON.parse(require("fs").readFileSync(0)).key1')
```

The endpoint is the [plain local address](../endpoints.md#azure-openai-and-cognitive-services-by-local-address) of the account, `http://<account>.openai.localhost:<port>`. The port is 10008 unless you change it. If your system does not resolve names under `.localhost`, use `http://127.0.0.1:10008`, which works while this is the only account. The checks use that form.

Run the promptfoo suite:

```bash
export AZURE_API_BASE_URL=http://evalsuite.openai.localhost:10008 AZURE_API_KEY="$key"
../promptfoo-tool/node_modules/.bin/promptfoo eval -c integrations/inference/promptfoo/suite.yaml --no-cache
```

The exit code is 0. With `suite-failing.yaml` it is 100. Without `--no-cache`, promptfoo can answer from its own cache and not ask the emulator.

For the SDK, start the emulator with `integrations/inference/azure-ai-evaluation/script.json`, create the account again, and run:

```bash
export AZURE_OPENAI_ENDPOINT=http://evalsuite.openai.localhost:10008 AZURE_OPENAI_API_KEY="$key"
cd integrations/inference/azure-ai-evaluation
../../../../sdk-tool/bin/python suite.py questions.jsonl /tmp/results.json
```

The exit code is 0. With `questions-failing.jsonl` it is 3. Python itself exits with 1 when it crashes, so a low score has a code of its own.

To use the same suites against Azure, set the endpoint and the key of the Azure account. The deployments need the same names.

## Write a script for your suite

- Give the judge a deployment of its own. A rule can then match on `"deployment": "judge"`.
- Put the rule for a wrong answer before the general rule. The first rule that matches answers.
- Requests sent at the same time take the answers of one rule in no fixed order. To get the same result each time, give each question a rule of its own, and do not ask the same question several times at once when its rule has several answers.
- To test a retry, let a rule answer `{ "status": 429, "retryAfter": 1 }` first and the text second.
- Scripted embeddings are made from a hash. Equal texts have similarity 1. For other texts the number has no meaning.
- A rule goes on where the last run stopped and starts over after its last answer. To be sure that a second run gets the same answers, restart the emulator, or let each run go through the answers of a rule completely.

## promptfoo

- **Set `apiBaseUrl`, not `apiHost`.** promptfoo puts `https://` in front of `apiHost`, and the local port speaks plain HTTP. `AZURE_API_BASE_URL` sets `apiBaseUrl` for all providers.
- **Embeddings of a local model need `dimensions` of at most 768** in the `config` of the embedding provider. The local model has no more. promptfoo sends no size by default, which means the full size of the Azure model, and the answer is `400 GlobalStackLocalModelLimit`. Scripted embeddings have the full size.
- **It posts to `r.promptfoo.app` even with `PROMPTFOO_DISABLE_TELEMETRY=1`.** It reports `telemetry disabled` with a user ID and the Node.js version. The suite works when the request fails. Block the host if nothing may leave the machine.
- **It looks for Google credentials.** When `gcloud` is installed, promptfoo runs it, and on a cloud machine `gcloud` calls the metadata server without the proxy. `GOOGLE_CLOUD_PROJECT=none` stopped this in our runs.
- **It treats 0 remaining requests as rate limited.** When a good answer has `x-ratelimit-remaining-requests: 0` or `x-ratelimit-remaining-tokens: 0`, promptfoo drops it, waits and asks again. The headers include the answer's own tokens, so one large answer on a small deployment is enough. The wait is `x-ratelimit-reset-requests`, up to 60 seconds, also when the tokens ran out and also after a `429`, where it comes before `retry-after-ms`. Give deployments a high `capacity` when a local model answers. Scripted and replayed answers have no such headers.
- **`perplexity` needs `passthrough: {logprobs: true}`** in the `config` of the chat provider. Without it promptfoo does not ask for log probabilities. A local model has to return them, see [Request settings with a local model](../configuration.md#request-settings-with-a-local-model). Scripted answers have none.
- **It does not parse streams.** With `passthrough: {stream: true}` the case ends in a parse error.

## Azure AI evaluation SDK

- **Set `fail_on_evaluator_errors=True`.** By default a row whose evaluator failed is left out of the metrics. In our run one of three rows failed and the pass rate was still 1.0. When every row fails, the metrics are empty and `evaluate()` still returns.
- **Gate on `<name>.binary_aggregate`.** It is the share of rows that passed. `evaluate()` does not fail on a low score, so the suite has to set the exit code. `suite.py` does.
- **Judge prompts are long.** One prompt of a built-in evaluator can be more than 1,000 tokens. With a local model, a deployment of capacity 1 allows 1,000 tokens per minute: the first such prompt passes and the next ones get `429` for up to a minute. Give the judge a higher `capacity`. Scripted answers have no rate limit.
- **It has no built-in evaluator that uses embeddings.** `SimilarityEvaluator` asks the judge.
- **BLEU, GLEU and METEOR need NLTK data.** The SDK downloads it on first use. Without a network, install the data before.

Out of scope, because they need a hosted service: the safety evaluators, `GroundednessProEvaluator` and `AzureOpenAIGrader`.
