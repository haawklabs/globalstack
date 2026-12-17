import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const stages = ['created', 'updated', 'deleted'];
const names = [...stages.map(stage => stage + '.png'), 'live.webm', 'replay.webm'];

export async function verifyMedia(dir, expected) {
  const bytes = await readFile(join(dir, 'manifest.json'));
  assert.equal(digest(bytes), expected, 'manifest changed');
  const { scope, resource, marks, hashes } = JSON.parse(bytes);
  assert.equal(scope, 'globalstack-local');
  assert.ok(resource && marks[0].revision && marks[1].revision && marks[0].revision !== marks[1].revision);
  assert.equal(marks[2].revision, null);
  assert.deepEqual(marks.map(mark => mark.stage), stages);
  for (const [index, mark] of marks.entries()) {
    assert.ok(Number.isFinite(mark.liveMs) && mark.liveMs > (marks[index - 1]?.liveMs ?? 0));
    assert.equal(mark.replayMs, 1000 * index);
  }
  const files = [];
  for (const name of names) {
    const data = await readFile(join(dir, name));
    assert.ok(data.length && digest(data) === hashes[name], 'missing or changed ' + name);
    files.push({ name, sha256: digest(data), expected: hashes[name] });
  }
  return { scope, resource, marks, manifestSha256: expected, files };
}

// Local browser evidence only. The replay is cut from the continuous recording.
export async function captureLifecycle({ port, base, app, arm, update, revision }) {
  const root = process.env.PORTAL_RECORD_DIR;
  await mkdir(root, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(root, app + '-'));
  const { chromium } = await import(process.env.PLAYWRIGHT_CORE ?? 'playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
  const viewport = { width: 1600, height: 960 };
  const resource = base + '/providers/Microsoft.App/containerApps/' + app;
  const marks = [], hashes = {};
  const live = join(dir, 'live.webm');
  try {
    const context = await browser.newContext({ viewport, recordVideo: { dir, size: viewport } });
    const page = await context.newPage();
    const start = performance.now();
    const video = page.video();
    await page.goto('http://127.0.0.1:' + port + '/');
    await page.locator('#updated:text-is("live")').waitFor();
    const row = page.locator(`.res[title="${resource}" i]`);
    async function mark(stage, value) {
      await page.waitForTimeout(900);
      if (value) {
        await row.evaluate(node => node.scrollIntoView({ block: 'center' }));
        assert.ok((await row.locator('.meta').innerText()).split(' · ').includes('revision ' + value));
      } else {
        await page.locator('#groups .empty').waitFor();
        assert.equal(await row.count(), 0);
      }
      const name = stage + '.png';
      marks.push({ stage, revision: value, liveMs: Math.round(performance.now() - start), replayMs: marks.length * 1000 });
      hashes[name] = digest(await page.screenshot({ path: join(dir, name) }));
      await page.waitForTimeout(1100);
    }
    const initial = (await row.locator('.meta').innerText()).match(/\brevision ([\w-]+)/)?.[1];
    assert.ok(initial && initial !== revision, 'missing or unchanged initial revision');
    await mark('created', initial);
    assert.equal((await update()).state, 'Succeeded');
    await row.locator('.meta').filter({ hasText: 'revision ' + revision }).waitFor();
    await mark('updated', revision);
    const status = (await arm('DELETE', base, undefined, '2021-04-01')).status;
    assert.ok(status >= 200 && status < 300);
    await page.locator('#groups .empty').waitFor();
    assert.equal((await arm('GET', base, undefined, '2021-04-01')).status, 404);
    await mark('deleted', null);
    await context.close();
    await rename(await video.path(), live);
  } finally { await browser.close(); }

  hashes['live.webm'] = digest(await readFile(live));
  const cuts = marks.map(({ liveMs }, i) =>
    `[0:v]trim=start=${(liveMs - 400) / 1000}:duration=1,setpts=PTS-STARTPTS[v${i}]`);
  cuts.push('[v0][v1][v2]concat=n=3:v=1:a=0[out]');
  await promisify(execFile)(process.env.FFMPEG || 'ffmpeg', ['-v', 'error', '-xerror', '-i', live,
    '-filter_complex', cuts.join(';'), '-map', '[out]', '-c:v', 'libvpx', '-b:v', '3M', '-threads', '3', join(dir, 'replay.webm')]);
  // Reject truncated output even when the encoder returned success.
  const { stdout } = await promisify(execFile)(process.env.FFMPEG || 'ffmpeg', ['-v', 'error', '-xerror',
    '-i', join(dir, 'replay.webm'), '-vf', 'fps=1,scale=1:1', '-pix_fmt', 'gray', '-f', 'rawvideo', '-'], { encoding: 'buffer' });
  assert.equal(stdout.length, stages.length, 'expected three seconds of replay');
  hashes['replay.webm'] = digest(await readFile(join(dir, 'replay.webm')));
  const scope = 'globalstack-local';
  const manifest = JSON.stringify({ scope, resource, marks, hashes }, null, 2);
  await writeFile(join(dir, 'manifest.json'), manifest);
  const recording = await verifyMedia(dir, digest(manifest));
  const portal = { scope, resource, ...Object.fromEntries(marks.map(mark => [mark.stage, { ...mark, captured: true }])) };
  return { portal, recording };
}
