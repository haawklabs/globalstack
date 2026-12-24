import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { isDependabotPullRequest } from './dependabot.cjs';
import { findDeniedContent } from './published-content.mjs';

export const types = ['feat', 'fix', 'perf', 'refactor', 'docs', 'test', 'build', 'ci', 'chore', 'revert', 'style'];
export const scopes = ['arm', 'runtime', 'storage', 'conformance', 'runners', 'bundles', 'docs', 'deps', 'ci', 'release'];

export function validatePullRequest(pr, { deniedHashes } = {}) {
  const { title = '' } = pr;
  const body = pr.body ?? '';
  const head = typeof pr.head === 'string' ? pr.head : (pr.head?.ref ?? '');
  const errors = [];
  // Dependabot capitalizes the subject for NuGet updates and offers no setting to change it.
  const subject = isDependabotPullRequest(pr) ? '[A-Za-z0-9]' : '[a-z0-9]';
  const match = title.match(new RegExp(`^([a-z]+)(?:\\(([a-z-]+)\\))?(!)?: (${subject}.*)$`));
  if (!match || !types.includes(match[1]) || (match[2] && !scopes.includes(match[2]))) {
    errors.push('Use a Conventional Commit title, for example fix(arm): reject invalid resource tags.');
  }
  // Dependabot writes its own titles, and grouped or nested-directory updates run past the limit.
  if (title.length > 72 && !isDependabotPullRequest(pr)) errors.push('Keep the title at 72 characters or fewer.');
  if (/[.\s]$/.test(title) || title.includes('\u2014')) errors.push('The title must not end with a period or whitespace, or contain an em dash.');
  if (head && !/^(?:feat|fix|perf|refactor|docs|test|build|ci|chore|revert|style|release|hotfix)\/[a-z0-9][a-z0-9._-]*$/.test(head)
    && !/^dependabot\/[A-Za-z0-9_./-]+$/.test(head)) {
    errors.push('Use a topic branch such as fix/request-validation.');
  }
  // A Dependabot description quotes upstream release notes, which this project does not write.
  const scanned = isDependabotPullRequest(pr) ? title : `${title}\n${body}`;
  if (findDeniedContent(scanned, deniedHashes ? { hashes: deniedHashes } : {}).some(item => item.kind === 'denied term')) {
    errors.push('The title or description contains a term this project does not publish.');
  }
  if (isDependabotPullRequest(pr)) return errors;
  const cleanBody = body.replace(/<!--[\s\S]*?-->/g, ' ');
  for (const heading of ['Why', 'What changed', 'How it was tested']) {
    const section = cleanBody.match(new RegExp(`^## ${heading}\\s*\\n([\\s\\S]*?)(?=^## |$(?![\\s\\S]))`, 'm'))?.[1]?.trim();
    if (!section || !/[a-zA-Z0-9]/.test(section)) errors.push(`Fill in the "${heading}" section.`);
  }
  if (match?.[3] && !/^## Breaking changes\s*\n\s*\S/m.test(cleanBody)) {
    errors.push('Add a Breaking changes section explaining the migration.');
  }
  return errors;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const pr = event.pull_request;
  const errors = validatePullRequest(pr);
  for (const error of errors) console.error(error);
  process.exitCode = errors.length ? 1 : 0;
}
