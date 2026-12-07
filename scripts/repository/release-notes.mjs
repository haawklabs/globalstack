import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

/** Body of the changelog section for a version, or null when there is none. */
export function changelogSection(markdown, version) {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex(line => line.startsWith(`## [${version}]`));
  if (start < 0) return null;
  const length = lines.slice(start + 1).findIndex(line => /^## /.test(line));
  const body = lines.slice(start + 1, length < 0 ? undefined : start + 1 + length).join('\n').trim();
  return { heading: lines[start], body };
}

/** Release notes for a tag. Throws when the tag, package version and changelog disagree. */
export function releaseNotes({ tag, version, changelog, allowUnreleased = false }) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error(`Tag "${tag}" is not of the form vMAJOR.MINOR.PATCH.`);
  if (tag !== `v${version}`) throw new Error(`Tag "${tag}" does not match package.json version "${version}".`);
  const section = changelogSection(changelog, version);
  if (!section?.body) throw new Error(`CHANGELOG.md has no section "## [${version}]" with content.`);
  if (!allowUnreleased && /unreleased/i.test(section.heading)) {
    throw new Error(`CHANGELOG.md still marks ${version} as unreleased. Replace "Unreleased" with the release date.`);
  }
  return section.body;
}

async function main([tag, ...flags]) {
  const output = flags.find(flag => flag.startsWith('--output='))?.slice('--output='.length);
  const root = new URL('../../', import.meta.url);
  const notes = releaseNotes({
    tag: tag ?? '',
    version: JSON.parse(await readFile(new URL('package.json', root), 'utf8')).version,
    changelog: await readFile(new URL('CHANGELOG.md', root), 'utf8'),
    allowUnreleased: flags.includes('--allow-unreleased'),
  });
  if (output) await writeFile(output, `${notes}\n`);
  else console.log(notes);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
