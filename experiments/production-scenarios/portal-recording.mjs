import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

// Records a portal page in a headless browser: frames every 700 ms (encoded to WebM by the browser's own
// MediaRecorder at the end), plus a labelled full-page screenshot and the page text at each mark.
// PLAYWRIGHT_CORE points at a playwright-core install; CHROMIUM at its browser binary.
export async function startPortalRecording({ url, dir, viewport = { width: 1600, height: 960 }, intervalMs = 700 }) {
  const { chromium } = await import(process.env.PLAYWRIGHT_CORE ?? 'playwright-core');
  await mkdir(dir, { recursive: true });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? resolve(homedir(), '.cache/ms-playwright/chromium-1248/chrome-linux64/chrome') });
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.getElementById('updated')?.textContent === 'live', null, { timeout: 15000 });
  const marks = [], frames = [];
  let capturing = true;
  const loop = (async () => {
    while (capturing) {
      try { frames.push((await page.screenshot({ type: 'jpeg', quality: 70 })).toString('base64')); } catch { /* page busy or closing */ }
      await new Promise(done => setTimeout(done, intervalMs));
    }
  })();
  return {
    page,
    async mark(label, { settleMs = 1500, open } = {}) {
      await page.waitForTimeout(settleMs);
      if (open) { await page.locator('.res', { hasText: open }).first().click(); await page.waitForTimeout(1200); }
      const file = `${String(marks.length + 1).padStart(2, '0')}-${label}.png`;
      await page.screenshot({ path: resolve(dir, file), fullPage: true });
      marks.push({ label, file, at: new Date().toISOString(), frame: frames.length, text: (await page.locator('body').innerText()).slice(0, 4000) });
      if (open) { await page.keyboard.press('Escape'); await page.waitForTimeout(300); }
    },
    async stop() {
      capturing = false; await loop;
      // Encode the frames to WebM inside Chromium: draw each on a canvas and record the canvas stream.
      const encoder = await context.newPage();
      await encoder.setContent('<canvas id="c"></canvas>');
      const webm = await encoder.evaluate(async ({ frames, width, height, fps }) => {
        const canvas = document.getElementById('c'); canvas.width = width; canvas.height = height;
        const ctx = canvas.getContext('2d');
        const recorder = new MediaRecorder(canvas.captureStream(fps), { mimeType: 'video/webm;codecs=vp8', videoBitsPerSecond: 4_000_000 });
        const chunks = []; recorder.ondataavailable = event => chunks.push(event.data);
        const stopped = new Promise(done => { recorder.onstop = done; });
        recorder.start();
        for (const frame of frames) {
          const image = new Image(); image.src = `data:image/jpeg;base64,${frame}`; await image.decode();
          ctx.drawImage(image, 0, 0, width, height);
          await new Promise(done => setTimeout(done, 1000 / fps));
        }
        recorder.stop(); await stopped;
        const bytes = new Uint8Array(await new Blob(chunks, { type: 'video/webm' }).arrayBuffer());
        let binary = ''; for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return btoa(binary);
      }, { frames, width: viewport.width, height: viewport.height, fps: 4 });
      await context.close(); await browser.close();
      const video = webm ? 'portal.webm' : null;
      if (video) await writeFile(resolve(dir, video), Buffer.from(webm, 'base64'));
      await writeFile(resolve(dir, 'marks.json'), JSON.stringify({ url, frames: frames.length, intervalMs, playbackFps: 4, marks, video }, null, 2));
      return { marks, video, frames: frames.length };
    },
  };
}
