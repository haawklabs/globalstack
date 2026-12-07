import assert from 'node:assert/strict';
import test from 'node:test';
import { changelogSection, releaseNotes } from './release-notes.mjs';

const changelog = ['# Changelog', '', '## [0.2.0] - 2026-12-01', '', '### Added', '- Second.', '', '## [0.1.0] - Unreleased', '', '### Added', '- First.', ''].join('\n');

test('a section ends at the next version heading and keeps its subsections', () => {
  assert.deepEqual(changelogSection(changelog, '0.2.0'), { heading: '## [0.2.0] - 2026-12-01', body: '### Added\n- Second.' });
  assert.equal(changelogSection(changelog, '0.1.0').body, '### Added\n- First.');
  assert.equal(changelogSection(changelog, '0.3.0'), null);
});

test('notes are returned when tag, version and changelog agree', () => {
  assert.equal(releaseNotes({ tag: 'v0.2.0', version: '0.2.0', changelog }), '### Added\n- Second.');
});

test('mismatched or malformed tags are rejected', () => {
  assert.throws(() => releaseNotes({ tag: 'v0.2.1', version: '0.2.0', changelog }), /does not match/);
  assert.throws(() => releaseNotes({ tag: '0.2.0', version: '0.2.0', changelog }), /not of the form/);
  assert.throws(() => releaseNotes({ tag: 'v0.2.0-rc.1', version: '0.2.0-rc.1', changelog }), /not of the form/);
});

test('a missing or undated changelog section is rejected', () => {
  assert.throws(() => releaseNotes({ tag: 'v0.3.0', version: '0.3.0', changelog }), /no section/);
  assert.throws(() => releaseNotes({ tag: 'v0.1.0', version: '0.1.0', changelog }), /unreleased/);
  assert.equal(releaseNotes({ tag: 'v0.1.0', version: '0.1.0', changelog, allowUnreleased: true }), '### Added\n- First.');
});
