# Azure Capture Classification

This report prevents shallow real-Azure captures from being interpreted as service parity.

- Fixtures: 896
- Cleanup verified: 896
- Cloud-validated operations: 0

## Validation Depth

| Depth | Count |
|---|---:|
| arm-surface | 88 |
| capture-infrastructure-gap | 332 |
| provider-accepted | 98 |
| provider-routing-or-parent-validation | 124 |
| provider-validation | 220 |
| subscription-or-provider-readiness | 34 |

## Caveat

`subscription-or-provider-readiness` captures, such as `MissingSubscriptionRegistration`, are useful evidence but do not prove provider-level semantics. Register the provider or enable the service, then rerun those cases before using them for emulator parity.

