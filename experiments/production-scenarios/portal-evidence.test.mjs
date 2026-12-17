import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { verifyMedia } from './portal-evidence.mjs';

const digest = data => createHash('sha256').update(data).digest('hex');

it('pins the local recording, replay and all three captures to the run manifest', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gs-portal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stages = ['created', 'updated', 'deleted'];
  const marks = stages.map((stage, i) => ({ stage, revision: ['r1', 'r2', null][i], liveMs: (i + 1) * 2000, replayMs: i * 1000 }));
  const hashes = {};
  for (const name of [...stages.map(s => s + '.png'), 'live.webm', 'replay.webm']) {
    await writeFile(join(dir, name), name);
    hashes[name] = digest(name);
  }
  const save = async () => {
    const data = JSON.stringify({ scope: 'globalstack-local', resource: '/app', marks, hashes });
    await writeFile(join(dir, 'manifest.json'), data);
    return digest(data);
  };
  const pin = await save();
  assert.equal((await verifyMedia(dir, pin)).files.length, 5);
  await assert.rejects(verifyMedia(dir, digest('other')), /manifest changed/);
  for (const name of Object.keys(hashes)) {
    await writeFile(join(dir, name), 'changed');
    await assert.rejects(verifyMedia(dir, pin), /missing or changed/);
    await writeFile(join(dir, name), name);
  }
  marks[1].revision = 'r1';
  await assert.rejects(verifyMedia(dir, await save()), assert.AssertionError);
  marks[1].revision = 'r2';
  marks[1].liveMs = 1000;
  await assert.rejects(verifyMedia(dir, await save()), assert.AssertionError);
  marks[1].liveMs = 4000;
  await rm(join(dir, 'replay.webm'));
  await assert.rejects(verifyMedia(dir, await save()), { code: 'ENOENT' });
});
