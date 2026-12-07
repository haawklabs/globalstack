# Azure Capture Classification

This report prevents shallow real-Azure captures from being interpreted as service parity.

- Fixtures: 932
- Cleanup verified: 932
- Cloud-validated operations: 0

## Validation Depth

| Depth | Count |
|---|---:|
| arm-surface | 90 |
| capture-infrastructure-gap | 281 |
| provider-accepted | 108 |
| provider-routing-or-parent-validation | 124 |
| provider-validation | 273 |
| subscription-or-provider-readiness | 56 |

## Caveat

`subscription-or-provider-readiness` captures, such as `MissingSubscriptionRegistration`, are useful evidence but do not prove provider-level semantics. Register the provider or enable the service, then rerun those cases before using them for emulator parity.

