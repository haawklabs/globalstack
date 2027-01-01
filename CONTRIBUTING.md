# Contributing

GlobalStack accepts changes through pull requests into `main`. Keep each change focused and describe its effect on users or maintainers.

The project is run as described in [GOVERNANCE.md](GOVERNANCE.md). The current maintainers are listed in [MAINTAINERS.md](MAINTAINERS.md).

## Branches and commits

Use a short-lived branch named `<type>/<description>`, such as `fix/request-validation` or `docs/storage-setup`. Automated `dependabot/*` branches are also accepted. Do not push directly to `main`.

Use Conventional Commits for commit messages and PR titles:

```text
fix(arm): reject invalid resource tags
feat(runtime): add queue delivery receipts
```

Types: `feat`, `fix`, `perf`, `refactor`, `docs`, `test`, `build`, `ci`, `chore`, `revert`, `style`.

Optional scopes: `arm`, `runtime`, `storage`, `conformance`, `runners`, `bundles`, `docs`, `deps`, `ci`, `release`.

Keep the full title at 72 characters or fewer. Start the subject with a lowercase letter and omit a final period. Mark breaking changes with `!`, for example `feat(arm)!: change resource IDs`, and explain the migration in a `Breaking changes` section.

### Commit identity

Commit with your GitHub noreply address and enable "Keep my email addresses private" in your GitHub email settings:

```bash
git config user.email <id>+<login>@users.noreply.github.com
```

## Contribution terms

GlobalStack is licensed under Apache-2.0. By submitting a contribution, such as a pull request, patch or suggested change, you agree that:

- it is licensed under Apache-2.0 with no additional terms, as section 5 of the license provides;
- you wrote it, or you otherwise have the right to submit it under Apache-2.0, including your employer's permission where your employer owns your work;
- any third-party material in it is named in the pull request with its source and license, and that license is compatible with Apache-2.0.

There is no separate contributor license agreement, and no sign-off line is required. The license does not grant rights to the project's names or logos; see [TRADEMARKS.md](TRADEMARKS.md).

## Pull requests

Before contributing, open an issue and wait for a repository administrator to apply the `accepted` label. Include a standalone line `Accepted issue: #123` in your PR body, referencing exactly one issue in this repository. The issue must remain open and accepted until merge. Removing the label or closing the issue causes the acceptance check to fail when the workflow runs.

Current repository administrators are exempt from the issue requirement. This exemption does not bypass CI, PR formatting, or main branch protection. Public repositories allow forks and PR creation; this policy gates merging rather than preventing those actions. Push access remains limited to authorized collaborators.

Fill in `Why`, `What changed` and `How it was tested` in the PR template. Include actual results and relevant limitations. An empty template does not satisfy the PR policy check.

Dependabot PRs are exempt from the accepted issue requirement and PR body sections. Both policy checks require the GitHub-provided author to be `dependabot[bot]` with account type `Bot`, a `dependabot/` branch, and matching source and target repository IDs. A branch name or label alone does not qualify. The 72 character title limit does not apply to them, because Dependabot generates its own titles. The Conventional Commit title format, branch conventions, CI, security checks, and branch protection still apply.

Use a draft PR while work is incomplete. Request review after the required checks pass. Prefer squash merging so the PR title becomes the commit message. Delete the topic branch after merge.

Required checks:

| Check | Purpose |
|---|---|
| `CI gate` | The jobs passed on Node 22, and in the merge queue also on Node 24, including conformance, service, GCP and repository tests, workflow lint, dependency audit and the demo |
| `Security gate` | Secret scan, dependency audit/review, and high-severity static-analysis checks pass |
| `Accepted issue` | An administrator authored the PR, it is a verified Dependabot update, or an open issue was labeled accepted by an administrator |
| `PR policy` | The PR title, branch name, required sections and breaking change details follow the conventions |

The repository protects `main` with required checks, pull requests, linear history, and restrictions on force pushes and deletion. These checks also apply to administrators.

`CI` and `Security` run on pull requests, again in the merge queue on the pull request combined with the latest `main`, and once a day on `main`; pushes to `main` are not rerun because every change arrives through the merge queue. The `CI gate` also runs the scenario unit and component tests. The full container scenarios are a release gate, not a CI check: they need 41 GiB of free disk and up to three hours, so maintainers run `npm run e2e:scenarios` on a workstation with the [host prerequisites](experiments/production-scenarios/README.md#host-prerequisites-for-document-processing) before merging changes that affect runtime behavior. The `Scenario regression` workflow stays available for a manual run.

## Local validation

`npm test` runs the local test suite. `npm run ci:local` runs the local Node.js checks. Run it before pushing so CI minutes are not spent on failures you can find locally.

```bash
npm ci
npm run ci:local
git diff --check
```

After a change of the capability registry run `npm run check:generated-docs`. It regenerates `docs/hybrid/`, and fails until the changed files are staged.

Install the pre-commit hooks once per clone. They run Gitleaks with `.gitleaks.toml` and the fixture identity check before each commit:

```bash
pre-commit install
```

The local suite skips the real Kubernetes runtime test unless Docker is explicitly requested:

```bash
npm run test:docker
```

That command can download container images and creates temporary Kubernetes containers. Verify available disk space first. Keep at least 40 GiB free. Use the targeted service E2E packs for changes to runtime behavior, and the platform matrix for changes to IaC runners. These are separate from the local CI gate.

### Language checks

CI discovers tracked files on every pull request and merge group. Run the inventory
with Python 3.12, then pass a group name to run its checker.

```bash
python3 scripts/repository/language_checks.py
python3 scripts/repository/language_checks.py javascript
python3 scripts/repository/test_language_checks.py
```

The quality job in `.github/workflows/ci.yml` lists the Python tools for each group.
Container checks need Docker on Linux. Compilation can fetch dependencies. The
nftables check needs the dedicated runner cgroup and uses check mode only.
Use a disposable runner for untrusted changes.

Register new source formats in `scripts/repository/language_checks.py` and add their
checks in `check_sources.py`. Unknown formats and unavailable tools fail CI. A
compile or syntax check alone does not verify client behavior. Run the corresponding
end-to-end scenario as well.

## Capturing from real Azure

The capture scripts under `scripts/capture/` and `gcp/scripts/capture/` sanitize responses before writing fixtures (`scripts/capture/capture-redaction.mjs`, `gcp/src/conformance/sanitizer.mjs`). Raw storage data-plane output is written to `dist/captures/`, which is ignored. Do not save unsanitized CLI output inside the repository.

Before committing a capture, review it by hand and run:

```bash
npm run check:fixture-identities
npm run check:published-content
docker run --rm -v "$PWD:/repo:ro" zricethezav/gitleaks:v8.30.1 git /repo --config /repo/.gitleaks.toml --no-banner
```

Replace subscription, tenant, principal, object, client and application IDs with `<subscription-id>`, `<tenant-id>` or placeholder GUIDs such as `00000000-0000-0000-0000-000000000001`. Replace emails with `example.com` addresses, resource names that carry run suffixes with stable placeholders, and regional routing or request IDs with neutral values. Built-in role definition IDs may stay under `roleDefinitions/`.

`check:published-content` also runs in CI and on PR titles and descriptions. It rejects em dashes and a maintainer list of private names and identifiers, stored as salted hashes in `scripts/repository/published-content.mjs`. It reports the file and line, not the term. Live captures name the shared resource group `rg-capture-shared` whatever `GLOBALSTACK_AZURE_SHARED_RESOURCE_GROUP` is set to.

## Support evidence

- Preserve rejection of unsupported resource types and operations.
- Verify a behavior change against documented Azure behavior, sanitized captures or a bounded official emulator integration.
- A successful local management request does not prove data-plane behavior.
- Keep capture setup failures distinct from provider validation.
- Keep model API calls and real Azure captures out of ordinary CI.
- Regenerate affected documentation with `npm run docs:nav`.
- Preserve required dependency licenses, copyright notices and attribution.

## Labels and releases

`.github/labels.json` defines the maintained label set. Preview synchronization with `node scripts/repository/sync-labels.mjs` and apply with `--apply` using a maintainer account.

Automation derives `type: feature`, `type: fix`, `type: performance`, `type: maintenance` and `breaking change` from PR titles. When a title changes, stale managed labels are removed. Contributors can add area labels to identify affected components.

Releases are cut by pushing a version tag; see `docs/RELEASING.md`. Release notes combine the changelog section with the pull request list from `.github/release.yml`. Before publishing a version, review the release gates in `docs/product/SECURITY-REVIEW.md`, verify the tag points to the reviewed commit, and state the supported scope and untested paths.

## Branch rules

A repository ruleset on `main` requires the `CI gate`, `PR policy`, `Accepted issue` and `Security gate` checks, a merge queue, signed commits, squash merges, resolved review conversations and linear history. It has no bypass list, so it applies to administrators, and it blocks force pushes and deletion of `main`. `.github/branch-protection.json` records the same policy for repositories that use classic branch protection, with an up-to-date branch in place of the merge queue.

To merge, choose **Merge when ready**. The queue tests the pull request on top of the latest `main` and any pull requests ahead of it, so a branch does not need updating by hand. `PR policy` and `Accepted issue` are about the pull request itself, which must pass them before it can be queued; in the queue, `.github/workflows/merge-queue.yml` reports them as passed.

No approval is required while the project has a single maintainer, since authors cannot approve their own pull requests. Code-owner approval becomes a requirement once there is a second maintainer; see [GOVERNANCE.md](GOVERNANCE.md).

The `accepted-issue` and `label-pr` workflows run after each `PR policy` run through `workflow_run`, so they have a write token on fork pull requests too. They run default-branch code or GitHub API calls only and never execute pull-request code. Keep it that way when changing them.

Dependency automation allows up to seven open version-update PRs: five for npm and two for GitHub Actions. Compatible updates are grouped. Security updates use a separate GitHub-managed limit. Major updates remain separate review work. Maintainers must complete the same required PR sections for automated PRs before merging; automation does not bypass the contribution checks.

### Hosted runner disk cleanup

Local test jobs reclaim unused preinstalled SDKs and Docker data before testing. Node and Python stay available. Test and security jobs run a bounded finalizer with `if: always()` after any artifact upload. Downloads and temporary inventories use `$RUNNER_TEMP/globalstack-ci`. The finalizer removes these directories, owned `gs-*` containers, and unused Docker images, build cache, networks and volumes. Each independent cleanup is attempted even if an earlier one fails, and a cleanup failure fails the job. Disk usage is logged before and after cleanup.

The script rejects operator machines and self-hosted runners. It preserves the checkout, npm cache and action state needed by post-job hooks. A forcibly terminated job may not finish its finalizer; hosted runner disposal provides the final isolation boundary. Metadata-only policy jobs do not build containers or download test SDKs and rely on that disposal.
