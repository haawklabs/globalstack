# Security

GlobalStack is a local development emulator. Its deterministic identities, local tokens, and service credentials emulate API behavior. They are not a production authentication boundary. Do not expose its endpoints to the internet or use production credentials or personal data in test workloads.

## Threat model

- GlobalStack is for local development and CI. It trusts anyone who can reach its ports.
- Direct host startup binds to loopback by default.
- The local bearer token (`globalstack-local-token`) and emulated credentials are fixed, public values. They are not secrets and do not protect anything.
- The Azure listeners reject requests whose `Host` header is not a loopback name, an IP address, an Azure service hostname, the configured bind host, or a host listed in `GLOBALSTACK_ALLOWED_HOSTS` (comma-separated, `*.example.test` for subdomains). The GCP listener applies the same rule with `googleapis.com` hostnames. This blocks DNS rebinding from a browser; it is not access control.
- Azure service hostnames are accepted by domain suffix. Domains where a customer can point a name at an address of their choice are excluded: `trafficmanager.net` and `azurecontainerapps.io` are rejected, and `azmk8s.io` names are accepted only for clusters the emulator registered. Residual risk: some Azure services (for example SQL Managed Instance and internal-mode API Management) publish VNet private addresses under the accepted suffixes. If GlobalStack listens on a private network address, a page could rebind such a name to that address. Keep the default loopback binding unless the network is trusted.
- Requests that carry an `Origin` header (browser requests) are rejected with 403 unless the origin's host is a loopback name or address, matches the request `Host`, is listed in `GLOBALSTACK_ALLOWED_HOSTS`, or the full origin is listed in `GLOBALSTACK_ALLOWED_ORIGINS` (comma-separated, for example `https://app.example.test`). This applies to the Azure and GCP listeners, so storage CORS preflights and Functions calls work from pages on `localhost`; list other page origins explicitly. Requests without `Origin`, such as CLIs and SDKs, are unaffected.
- GCP Cloud Tasks dispatch only to `http` or `https` targets on `localhost`, a loopback address, or a host in `GLOBALSTACK_ALLOWED_HOSTS`. Link-local, metadata, private and public addresses are rejected unless listed. Other targets are rejected when the task is created, and redirects are recorded as the attempt's result, not followed.
- Docker-backed features (local AKS clusters, native Functions and Container Apps workers, the isolated Service Bus backend) give host-root-equivalent access through the Docker socket. Local AKS clusters run privileged containers. These features are off by default and run only when `GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1` is set. With it, `globalstack start` runs the container image that a deployed Function App, Container App or web app names, so anyone who can reach the management API can start any image in the local Docker image store. Images for these apps are never pulled (container groups, virtual machines and AKS clusters do pull from registries; see `docs/security/network-behaviour.md`), and each app container runs without capabilities on an internal Docker network of its own. Storage then also accepts the managed identity tokens GlobalStack issues to those workloads, checked against role assignments.
- Managed workload bridges require a [verified Linux host input policy](docs/security/network-behaviour.md#linux-host-input-policy-for-docker-workloads) by default. The policy blocks connections to wildcard host listeners. App callbacks require explicitly bound IPv4 TCP sockets in the reserved `globalstack` cgroup. Keep unrelated services outside this group and replace the 0.1.7 policy before upgrading. Recreate older networks before relying on the policy.
- The grader interface (`GLOBALSTACK_GRADER_PORT`, off by default) is the one listener with a secret: it requires the bearer token in `GLOBALSTACK_GRADER_TOKEN` (at least 32 characters, compared in constant time) and binds `GLOBALSTACK_GRADER_HOST`, by default loopback, independent of `GLOBALSTACK_HOST`. It lets an evaluation grader read stored resources and a hash-chained log of the requests the other listeners answered. While it is enabled, `/_globalstack/state`, `/_globalstack/calls` and the portal's data routes answer `403` on the other listeners unless `GLOBALSTACK_ALLOW_AGENT_ADMIN=1`. It separates the grader from an agent at the network level only. It is not a sandbox: an agent that can signal, restart or write to the emulator process, read its environment, or reach its Docker socket can defeat it, so run the emulator in a container separate from the agent and give the token only to the grader. The listener is plain HTTP, and its resource listing can hold secrets such as app settings. See [the grader interface](docs/evaluation/grader-interface.md).
- Binding beyond loopback (`GLOBALSTACK_HOST`, which the container image sets to `0.0.0.0`) gives everything on that network every listener: the management API, all data planes with the secrets and keys stored in them, the state routes and, when enabled, the proxy for Azure hostnames. The local management token is public knowledge, so it stops no one. The network boundary is the only control: attach the emulator only to networks whose every member may do everything, such as an internal network shared with one agent.
- The proxy for Azure hostnames (`GLOBALSTACK_AZURE_PROXY`, off by default) makes clients that trust the local certificate accept the emulator as any Azure hostname it answers for. `/_globalstack/tls/certificate` serves that certificate without authentication and never the key. Whoever holds the key in `GLOBALSTACK_TLS_DIR` can impersonate those hostnames to such clients, so do not share that directory with clients. With `on`, a caller on the emulator's loopback, which includes containers that share its network namespace, can open connections to any host on port 443 through it. `strict` refuses every host the emulator does not answer for, for every caller. See [clients in another container](docs/evaluation/container-networking.md).
- Never expose GlobalStack to a network you do not control.

## Report a vulnerability privately

Use [GitHub private vulnerability reporting](https://github.com/haawklabs/globalstack/security/advisories/new). Include the affected commit, a minimal reproduction using synthetic data, impact, and any suggested mitigation. Do not put credentials or exploit details for an unresolved issue into a public issue or PR.

If the form is unavailable to you, open a public issue that asks a maintainer to contact you, without any details of the vulnerability.

Maintainers aim to acknowledge a report within two working days and to agree a disclosure date with the reporter. Fixed vulnerabilities are published as GitHub security advisories and noted in the changelog.

## Supported versions

GlobalStack is before 1.0, so only the newest release line receives security fixes.

| Version | Security fixes |
|---|---|
| `main` | Yes |
| Latest `0.1.x` release | Yes, in the next patch release |
| Older releases | No. Upgrade to the latest release. |

## Runtime boundaries

- Direct host startup binds to loopback by default. `GLOBALSTACK_HOST` explicitly overrides the full emulator's bind address; `GLOBALSTACK_ARM_HOST` overrides ARM separately.
- Containers listen on their internal interfaces. Publish host ports on `127.0.0.1`, as shown in the quickstart. Generated optional emulator compose files also publish on loopback.
- ARM request bodies are limited to 8 MiB. ARM internal errors return a generic response without exception details. Other service-specific parsers still need a systematic size and timeout review.
- Optional Kubernetes support creates privileged containers and requires `GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1`. The development compose stack mounts the Docker socket for that option; remove the mount if you do not use it. Both require a trusted, disposable development host and must not process untrusted submissions on a shared host.
- Workflow, webhook, pipeline and gateway emulation can make outbound requests to destinations that deployed resources name. `GLOBALSTACK_OUTBOUND` limits these calls. When unset, API Management and Front Door refuse unresolved backends on recognized Azure domains before DNS lookup. Explicit `open` removes that restriction. Use `local` for loopback and local listeners, `deny` to disable outbound calls, or `allow:<list>` for specific hosts and ranges. In every mode, link-local and metadata addresses (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::254`) and the grader listener's port are refused unless an allow list explicitly covers the address and, for the grader, the port. With the grader interface on, the default is `local`. The check is made on the resolved address, and the connection goes to the address that was checked. Destinations named by operator settings, image pulls and traffic of workload containers are outside this policy. It is a check inside the process, so network egress restrictions and untrusted-workload isolation remain operator responsibilities, and this project is not a sandbox for hostile IaC. [Network behaviour](docs/security/network-behaviour.md) lists every outbound path, what triggers it and how to turn it off.
- Management state is ephemeral unless `GLOBALSTACK_STATE_DIR` is set. Data-plane backends can retain state in their own containers or volumes; dispose of only the resources owned by your run.

## Secrets and evidence

Never commit cloud credentials, personal data, private keys, `.env` files, or unsanitized logs. Use synthetic identifiers and data in reproductions. The generic Azure capture command and storage lifecycle sanitizer redact sensitive fields, common credential-bearing URLs, email addresses, and account identifiers; it omits unstructured CLI diagnostics and non-JSON response bodies. Sanitization is not anonymization: review captures manually before committing them. Other capture utilities require their own review.

The Gitleaks workflow scans reachable Git history with the default rules plus the repository rules in `.gitleaks.toml`, which flag personal paths, non-example fixture emails and evidence directories. Its only exceptions are the publicly documented Azurite development key, labelled at each use as a local-only test value, Microsoft Graph's published permission IDs, a deliberately invalid test certificate, the fixed public local bearer token, and the uncommitted `node_modules/` and `dist/` directories for local tree scans. CI also runs `npm run check:fixture-identities`, which rejects real-looking tenant, subscription and principal identifiers in fixtures, and `npm run check:published-content`, which rejects private names and identifiers on a hashed list. Any scanner exception requires maintainer review.

## Automated checks

PRs must pass runtime tests, repository policy, issue acceptance, and the security workflow. CodeQL analyzes JavaScript and TypeScript with `security-extended`; high and critical findings fail the security gate. Lower-severity results remain in GitHub code scanning for review. Dependency audit and dependency review block known moderate-or-higher advisories. New dependencies must use a license from the configured review list or receive a reviewed policy change.

Checks run on every PR and daily on `main`. GitHub Actions use pinned commits and limited token permissions. Privileged metadata workflows execute trusted default-branch code only. CI does not run paid cloud captures or model API calls.

Passing automated checks does not certify Azure compatibility, freedom from vulnerabilities, or legal or regulatory compliance. See [the security review](docs/product/SECURITY-REVIEW.md) for evidence and remaining work.
