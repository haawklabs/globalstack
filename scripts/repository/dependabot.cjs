// Use GitHub-provided author and repository metadata, never labels or the event actor.
function isDependabotPullRequest(pr) {
  return pr?.user?.login === 'dependabot[bot]'
    && pr.user.type === 'Bot'
    && typeof pr.head?.ref === 'string'
    && /^dependabot\/[a-z0-9_./-]+$/.test(pr.head.ref)
    && Number.isSafeInteger(pr.base?.repo?.id)
    && pr.base.repo.id > 0
    && pr.head?.repo?.id === pr.base.repo.id;
}

module.exports = { isDependabotPullRequest };
