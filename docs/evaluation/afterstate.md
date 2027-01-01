# Check Table isolation with Afterstate

The reset check writes one entity through the Azure Table API. Before reset it checks that a signed point read and a complete collection query both return the entity. After reset it checks that the account is unavailable through both APIs. It provisions the same account, signs with the current key and reads the original entity. It also queries the table and requires a complete result that agrees with the point read. Registering an existing account preserves its tables. Creating an existing table leaves its rows intact. If the table is missing, it creates the table and repeats both reads before writing any entities.

The restore check uses two entities in one table. It saves a snapshot with A, replaces A and inserts B. It checks A by key and collection before saving. It checks changed A and B both ways before restore, then repeats both reads after restore. Afterstate judges the reset and A. The collector checks B and verifies the worker's request history before submitting evidence.

GlobalStack and Afterstate share an owner. The released judge evaluates evidence from disposable emulators. The result covers the fixture keys and fields.

## Run from a source checkout

Use Linux on amd64, Node.js 22 and the checkout's installed npm dependencies. Download the plain `afterstate-linux-amd64` file from [Afterstate v0.2.0](https://github.com/haawklabs/afterstate/releases/tag/v0.2.0) into `dist/afterstate/` on the host. Verify the SHA-256 pin before running the check.

```bash
printf '%s  %s\n' \
  a8a6624b49f5a75ae41ca4eef9ce8bcea968fb1012ab2946f93ae7a2f4d0f60b \
  dist/afterstate/afterstate-linux-amd64 | sha256sum --check &&
AFTERSTATE_BINARY="$PWD/dist/afterstate/afterstate-linux-amd64" \
  node integrations/afterstate/afterstate.test.mjs
```

The check also verifies the pin before it runs the judge. The runtime check needs local TCP listeners and does not need internet access. Run it on a trusted host outside any agent sandbox. Keep the binary, process environment and temporary files out of agent mounts. Loopback alone does not isolate processes that share a host user or network namespace.

## Read the result

The suite passes when both live scenarios pass and every negative control is refused for the expected reason. A failed test names the scenario and check. Endpoint, lineage and cleanup failures mean the collector could not establish trustworthy evidence. If a transition answer is lost, rerun the suite with fresh workers.

Inspect part 1 downloads the release over HTTPS with bounded retries, verifies its SHA-256 and runs the suite after the scorer succeeds.
