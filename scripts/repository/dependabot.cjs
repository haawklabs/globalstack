// Use GitHub-provided author and repository metadata, never labels or the event actor.
// Branch names carry the package name, which keeps its case for NuGet, Maven and Go modules.
function isDependabotPullRequest(pr) {
  return pr?.user?.login === 'dependabot[bot]'
    && pr.user.type === 'Bot'
    && typeof pr.head?.ref === 'string'
    && /^dependabot\/[A-Za-z0-9_./-]+$/.test(pr.head.ref)
    && Number.isSafeInteger(pr.base?.repo?.id)
    && pr.base.repo.id > 0
    && pr.head?.repo?.id === pr.base.repo.id;
}

module.exports = { isDependabotPullRequest };
