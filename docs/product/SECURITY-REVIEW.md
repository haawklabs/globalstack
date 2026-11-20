# Security review

This document lists the security controls in place and the work remaining before a stable release. It is a checklist, not a compliance certification or penetration-test report.

## Controls in place

- Secret scanning with Gitleaks. Matches in the tree are synthetic resource names, code expressions, or the public Azurite development key.
- Loopback defaults for the full host emulator and generated optional backend port mappings. Container-internal listeners remain configurable for Docker networking.
- `Host` header allowlists on the Azure and GCP listeners to block DNS rebinding. See [SECURITY.md](../../SECURITY.md) for the accepted hostnames and residual risk.
- An 8 MiB ARM body limit, request and header timeouts, malformed-URL responses, and generic internal-error responses, with regression tests.
- Redaction of subscription identifiers in lifecycle captures. The generic Azure capture command redacts structured secrets, account identifiers, cookies, email addresses, and common URL credentials, and omits unstructured CLI diagnostics and non-JSON bodies. Other capture paths are not covered.
- Gitleaks, CodeQL security-extended analysis, dependency review, dependency audit, and CycloneDX inventory generation in CI.
- Apache-2.0 metadata on first-party package manifests. The source license does not replace third-party dependency or runtime-image terms.

## Release gates

| Area | Evidence needed before a stable release |
|---|---|
| Runtime isolation | Test all parser limits, outbound URL handling, container privileges, Docker socket access, and cleanup ownership. Current emulation is for trusted workloads on isolated development hosts. |
| Privacy | Review every capture generator and fixture family. Confirm provenance, permission to redistribute, and removal of account identifiers, credentials, personal data, and proprietary payloads. Automated secret detection cannot establish this. |
| Dependencies | Review the generated SBOM and third-party license texts. Optional native dependencies may lack license metadata in the lockfile; do not treat an empty field as license approval. |
| Container distribution | Review each optional image's redistribution and EULA conditions. A source release does not establish permission to redistribute every referenced image. Pin and scan release images before publication. |
| Compatibility | Rerun the native IaC matrix and affected service packs. Local conformance results do not establish full Azure behavior. |
| Security evidence | Review CodeQL findings, including lower-severity alerts, and reproduce fixes. Record the exact code revision, tool versions, exclusions, and test scope in release evidence. |
| Governance | Keep required checks active. Review CI, scanner exceptions, licensing changes, and credentials independently when another maintainer is available. |

The project does not claim SOC 2, ISO 27001, GDPR, or other regulatory certification. Compatibility claims must be limited to evidence actually collected.
