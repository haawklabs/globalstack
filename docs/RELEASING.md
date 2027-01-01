# Releasing GlobalStack

A release is cut by pushing a `vMAJOR.MINOR.PATCH` tag. The [release workflow](../.github/workflows/release.yml) does the rest. Nothing is published from a workstation.

## What a release publishes

| Artifact | Where |
|---|---|
| Container image for `linux/amd64` and `linux/arm64`, tagged with the version and `latest` | `ghcr.io/haawklabs/globalstack` |
| npm tarball `globalstack-azure-<version>.tgz` | GitHub Release asset, and the npm registry when `NPM_PUBLISH` is `true` |
| CycloneDX SBOM `globalstack-azure-<version>.cdx.json` of the shipped dependencies | GitHub Release asset |
| `SHA256SUMS` for the tarball and SBOM | GitHub Release asset |
| Build provenance attestations for the tarball and the image | GitHub attestations; the image attestation is also pushed to the registry |
| SPDX SBOM of each image platform | The registry, as a BuildKit attestation: `docker buildx imagetools inspect ghcr.io/haawklabs/globalstack:<version> --format '{{ json .SBOM }}'` |

The npm package name is `globalstack-azure`; the command it installs is `globalstack`. The `npm registry` job publishes the release tarball to the npm registry when the repository variable `NPM_PUBLISH` is `true`, and is skipped otherwise. It uses npm trusted publishing: the job proves its identity to npm with a GitHub OIDC token, so the repository stores no npm token, and npm records build provenance for the version.

## Steps

1. Review the release gates in [the security review](product/SECURITY-REVIEW.md) and run `npm run e2e:scenarios` on a workstation.
2. Open a pull request that sets `version` in `package.json` (then `npm install --package-lock-only`) and as the default of the `version` input in `.github/actions/setup-globalstack/action.yml`, and, in `CHANGELOG.md`, changes the heading of that version from `Unreleased` to the release date, for example `## [0.1.0] - 2026-12-15`. Merge it.
3. Start the `Release` workflow manually on `main` with `dry_run` on. It runs every build and check and publishes nothing.
4. Tag the merged commit on `main` and push the tag:

   ```bash
   git switch main && git pull --ff-only
   git tag -a v0.1.0 -m "GlobalStack 0.1.0"
   git push origin v0.1.0
   ```

5. Watch the run. When the `Release gate` job passes, check the GitHub Release, then verify the artifacts:

   ```bash
   gh release download v0.1.0 --repo haawklabs/globalstack
   sha256sum --check SHA256SUMS
   gh attestation verify globalstack-azure-0.1.0.tgz --repo haawklabs/globalstack
   gh attestation verify oci://ghcr.io/haawklabs/globalstack:0.1.0 --repo haawklabs/globalstack
   ```

6. The `Docs site` workflow starts when the release run succeeds and rebuilds docs.haawklabs.com from `main`. Check that it passes. Start it manually to repeat it. A page is published only when `docs/site.yml` lists it.

## What the workflow checks

- The tag is `v` followed by the `package.json` version, the tagged commit is on `main`, and `CHANGELOG.md` has a dated section for the version. That section becomes the release notes, followed by the pull request list from `.github/release.yml`.
- `npm run ci:local` passes.
- The [client checks](../.github/workflows/client-checks.yml) pass on the released commit. Nothing is packaged or pushed until all 15 client rows pass. The GitHub Release includes the table in its notes and attaches the JSON and Markdown.
- The packed tarball installs into an empty project, and the installed `globalstack` command reports the version, starts on free ports, answers `/_globalstack/health` and stops cleanly (`scripts/repository/smoke-packed-tarball.mjs`).
- The shipped dependencies pass the license policy.

## Dry runs and failed runs

A manual run on a branch is always a dry run: it builds the tarball, SBOM and both image architectures, and skips registry sign-in, pushes, attestations and the GitHub Release. The dry run accepts a changelog section that is still marked `Unreleased`.

If a tag run fails before the `GitHub Release` job, fix the cause on `main`, delete the tag, and tag the new commit. If only a later job failed for a transient reason, rerun the failed jobs, or start the workflow manually on the tag with `dry_run` off. Image tags are overwritten by a rerun; an existing GitHub Release is not, so delete it first if it must be recreated.

## Requirements

- npm trusted publishing needs the `globalstack-azure` package to exist on the npm registry with this repository and `release.yml` set as its trusted publisher. A package owner publishes the first version by hand from a release tarball, adds the trusted publisher in the package settings on npmjs.com, and then sets `NPM_PUBLISH` to `true`.
- The `docs-site` environment, limited to `main`, holds `DOCS_WORKFLOW_TOKEN`: a fine-grained token for the docs repository only, with the `Actions` permission set to read and write. Replace it before it expires; without it the `Docs site` workflow fails and the release itself is not affected.
- Artifact attestations need a public repository, or a private one on a plan that includes them. The attestation steps fail otherwise.
- The `globalstack` package under the `haawklabs` organization is linked to this repository. Its visibility is set by an organization owner in the package settings.
