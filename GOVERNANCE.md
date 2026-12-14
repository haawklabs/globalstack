# Governance

GlobalStack is an independent open source project hosted by the [haawklabs](https://github.com/haawklabs) organization.

## Roles

- **Maintainers** have write access, review and merge pull requests, triage issues and cut releases. The current maintainers are listed in [MAINTAINERS.md](MAINTAINERS.md) and own all paths in [CODEOWNERS](.github/CODEOWNERS).
- **Contributors** are everyone who opens an issue, a discussion or a pull request.

The project has one maintainer today. The GitHub organization that hosts it has two owners, so access to the repository, its releases and its security settings does not depend on a single account. A contributor with a record of sound, reviewed changes can be invited to become a maintainer; code-owner approval becomes a merge requirement as soon as there is a second one.

## Decisions

Day-to-day decisions are made in issues and pull requests. A change to the public API, the conformance model, the security model or this document needs an issue that stays open for comment for at least seven days before it merges. Where there is no consensus, the maintainers decide and record the reason in the issue.

## Changes to `main`

Every change reaches `main` through a pull request that passes the required checks described in [CONTRIBUTING.md](CONTRIBUTING.md). The rules apply to maintainers and administrators too.

## Review policy

Every pull request needs the required checks to pass before it merges: CI, PR policy, issue acceptance and the security gate. The maintainer reviews the full diff of every pull request, including automated dependency updates. Changes to workflows, release automation or the security model get a second look for token permissions, pinned actions and untrusted input. Once there is more than one maintainer, a pull request needs approval from a maintainer other than its author.

## Security response

Vulnerabilities are reported privately as described in [SECURITY.md](SECURITY.md). The maintainers aim to acknowledge a report within two working days, agree a disclosure date with the reporter, fix the newest release line first, and publish a GitHub security advisory and a changelog entry when the fix is released.

## Continuity

The haawklabs organization owns the repository, the container image and the npm package. If the current maintainer can no longer continue, the organization owners will appoint a successor maintainer or archive the repository. Archiving is announced in the README and in a pinned issue at least 30 days in advance, except where a security issue makes that unsafe.
