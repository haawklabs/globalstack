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
      marks.push({ stage, revision: value, replayMs: marks.length * 1000 });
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
  await alignReplay(dir, marks);
  hashes['replay.webm'] = digest(await readFile(join(dir, 'replay.webm')));
  const scope = 'globalstack-local';
  const manifest = JSON.stringify({ scope, resource, marks, hashes }, null, 2);
  await writeFile(join(dir, 'manifest.json'), manifest);
  const recording = await verifyMedia(dir, digest(manifest));
  const portal = { scope, resource, ...Object.fromEntries(marks.map(mark => [mark.stage, { ...mark, captured: true }])) };
  return { portal, recording };
}

// Browser timestamps can drift from the WebM timeline under load. Locate each
// stable one-second interval by comparing the visible resource list with its PNG.
async function frames(path) {
  const { stdout } = await promisify(execFile)(process.env.FFMPEG || 'ffmpeg', ['-v', 'error', '-xerror',
    '-i', path, '-vf', 'fps=5,crop=380:960:0:0', '-pix_fmt', 'gray', '-f', 'rawvideo', '-'],
  { encoding: 'buffer', maxBuffer: 128 * 1024 * 1024 });
  return stdout;
}

const pixels = 380 * 960;
function difference(video, offset, image, mask) {
  let total = 0;
  for (let i = 0; i < pixels; i++) total += Math.abs(video[offset * pixels + i] - image[i]);
  // Small text changes (e.g. r1 to rec2) can disappear in an average over the panel.
  // Reject a frame that matches the other revision on the pixels that distinguish them.
  if (mask) {
    let error = 0;
    for (const i of mask) error += Math.abs(video[offset * pixels + i] - image[i]);
    if (error / mask.length > 45) return Infinity;
  }
  return total / pixels;
}

export async function alignReplay(dir, marks) {
  const live = join(dir, 'live.webm');
  const video = await frames(live);
  const images = [];
  let from = 0;
  for (const mark of marks) {
    const { stdout: image } = await promisify(execFile)(process.env.FFMPEG || 'ffmpeg', ['-v', 'error',
      '-i', join(dir, mark.stage + '.png'), '-vf', 'crop=380:960:0:0',
      '-pix_fmt', 'gray', '-f', 'rawvideo', '-'], { encoding: 'buffer' });
    assert.equal(image.length, pixels);
    images.push(image);
  }
  const mask = [];
  for (let i = 0; i < pixels; i++) if (Math.abs(images[0][i] - images[1][i]) > 90) mask.push(i);
  assert.ok(mask.length, 'no visible revision change');
  for (const [index, mark] of marks.entries()) {
    const errors = Array.from({ length: video.length / pixels }, (_, i) => difference(video, i, images[index], index < 2 ? mask : null));
    let best = Infinity, first;
    for (let i = from; i + 5 <= errors.length; i++) {
      const distance = Math.max(...errors.slice(i, i + 5));
      if (distance < best) { best = distance; first = i; }
    }
    assert.ok(best < 4, 'no stable live video match for ' + mark.stage + ': ' + best);
    mark.liveMs = first * 200 + 500;
    from = first + 5;
  }
  const cuts = marks.map(({ liveMs }, i) =>
    `[0:v]trim=start=${(liveMs - 500) / 1000}:duration=1,setpts=PTS-STARTPTS[v${i}]`);
  cuts.push('[v0][v1][v2]concat=n=3:v=1:a=0[out]');
  const replay = join(dir, 'replay.webm');
  await promisify(execFile)(process.env.FFMPEG || 'ffmpeg', ['-v', 'error', '-xerror', '-i', live,
    '-filter_complex', cuts.join(';'), '-map', '[out]', '-c:v', 'libvpx', '-b:v', '3M', '-threads', '3', replay]);
  const decoded = await frames(replay);
  assert.equal(decoded.length, stages.length * 5 * pixels);
  for (let i = 0; i < stages.length * 5; i++) {
    const stage = Math.floor(i / 5);
    assert.ok(difference(decoded, i, images[stage], stage < 2 ? mask : null) < 4, 'replay mismatch for ' + stages[stage]);
  }
}
