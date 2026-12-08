# Third-party notices

GlobalStack's own source is licensed under Apache-2.0. Dependencies and fixtures retain their own licenses. Keep each installed dependency's license and copyright files when distributing source, tools, or container images. This file records the additional license review for the locked Pulumi TypeScript sample; it is not a complete license inventory for every optional backend or operating-system package.

## Pulumi TypeScript sample dependencies

The sample lockfile retains package origins and integrity hashes. Dependency security CI checks known vulnerabilities and license metadata. The following license policy additions were reviewed for this development toolchain on 2026-11-04:

- **BlueOak-1.0.0:** retain the license text or its [canonical link](https://blueoakcouncil.org/license/1.0.0) with redistributed copies. This applies to the locked packages listed below. Individual package notices and separately licensed bundled components still apply.
- **Python-2.0:** `argparse` 2.0.1 retains its upstream `LICENSE`, including the Python license and copyright notices. GlobalStack does not modify that package. See the [license text](https://spdx.org/licenses/Python-2.0.html) and [package source](https://github.com/nodeca/argparse).
- **CC-BY-3.0, scoped data exception:** `spdx-exceptions` 2.5.0 contains SPDX exception identifiers. The upstream attribution is: Copyright © 2010-2015 Linux Foundation and its Contributors. The package was assembled by Kyle Mitchell from the SPDX specification. GlobalStack uses the package unchanged. Retain its README attribution and the [CC-BY-3.0 license](https://creativecommons.org/licenses/by/3.0/) when redistributing it. [Package source](https://github.com/kemitchell/spdx-exceptions.json). This review does not imply endorsement by the Linux Foundation, SPDX, or the package author. CI permits this exact package version; other CC-BY dependencies still require review.

| Blue Oak package | Locked version |
|---|---|
| @isaacs/nonrecursive-glob-match | 1.0.3 |
| chownr | 3.0.0 |
| common-ancestor-path | 2.0.0 |
| glob | 14.0.3 |
| isexe | 4.0.0 |
| lru-cache | 11.5.3 |
| minimatch | 11.0.4 |
| minipass | 7.1.3 |
| minipass-flush | 1.0.7 |
| path-scurry | 3.0.0 |
| tar | 7.5.22 |
| yallist | 5.0.0 |

The vulnerability threshold was not lowered and no advisory was exempted. License approval does not waive attribution, notice retention, or downstream distribution obligations.

## Microsoft container images

GlobalStack does not include or redistribute Microsoft's SQL Server, Service Bus emulator or Event Hubs emulator images. Some features pull and start them from `mcr.microsoft.com`, under Microsoft's license terms, only after you accept those terms with `GLOBALSTACK_ACCEPT_MICROSOFT_EULA=Y`:

- [SQL Server container image](https://learn.microsoft.com/sql/linux/sql-server-linux-configure-environment-variables)
- [Azure Service Bus emulator](https://github.com/Azure/azure-service-bus-emulator-installer/blob/main/EMULATOR_EULA.txt)
- [Azure Event Hubs emulator](https://github.com/Azure/azure-event-hubs-emulator-installer/blob/main/EMULATOR_EULA.md)

## Microsoft Quickstart fixtures

The three pinned fixtures in `fixtures/upstream/azure-quickstarts/` retain their original bytes and the accompanying MIT license. Their source revision and SHA-256 digests are in `provenance.json` in that directory.
