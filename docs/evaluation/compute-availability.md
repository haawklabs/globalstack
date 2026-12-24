# Rehearsing compute limits during ARM validation

Pass a synthetic snapshot to the ARM server to test a deployment against a
specific capacity budget. The server makes no Azure calls. Without a snapshot
the capacity check is disabled.

```js
const server = createArmServer({
  store,
  computeAvailability: {
    eastus: {
      remainingVcpus: 8,
      families: { general: 4 },
      sizes: {
        Standard_Test: { family: 'general', vcpus: 2 },
        Standard_Restricted: { family: 'general', vcpus: 2, unavailable: true },
      },
    },
  },
});
```

In this example, two Standard_Test VMs fit. A third exceeds the family
budget even though six vCPUs fit within the regional budget. Each Provider
or ProviderNoRbac validation starts with the same values. Concurrent requests
have separate counters. Settings are copied at handler creation and are
independent of resource snapshots. Template validation and writes are unchanged.

The check counts gross requested capacity for new deployments. It does not
subtract existing resources on updates, reserve quota or simulate scaling.
Use it for creation rehearsals. A family without a limit shares only the
regional budget. Unknown regions, sizes and unresolved pool counts contribute
no usage. Use a separate handler for each subscription profile.

* VM API 2024-03-01 checks regional size restrictions and quota. The supported
  profile uses an omitted OS disk or FromImage, and omitted or Standard security.
* AKS API 2024-10-01 counts explicitly sized pools with positive integer
  counts against quota. VM size restrictions do not predict AKS eligibility.
* Zone restrictions and live allocation capacity are outside this snapshot.
  A successful validation cannot guarantee that Azure will allocate a VM.

Use synthetic settings in shared tests. Keep subscription-specific snapshots
private and refresh them when comparing with live Azure.
