import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
const exec = promisify(execFile);

export async function observeNativeWorkerImage({ resourceId, expectedImage, deadline, retainPrivate = async () => {} }) {
  assert.match(expectedImage, /^sha256:[a-f0-9]{64}$/);
  assert.match(resourceId, /^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft.Web\/sites\/gs[a-f0-9]{12}-worker$/i);
  const remaining = () => { const left = deadline - Date.now(); assert.ok(left > 0); return Math.min(10000, left); };
  const ids = (await exec('docker', ['ps', '-q', '--no-trunc', '--filter', `label=globalstack.resource-id=${resourceId.toLowerCase()}`],
    { timeout: remaining(), maxBuffer: 65536 })).stdout.trim().split('\n').filter(Boolean);
  assert.equal(ids.length, 1, 'Exactly one active owned worker is required');
  const inspected = JSON.parse((await exec('docker', ['inspect', ids[0]], { timeout: remaining(), maxBuffer: 1024 ** 2 })).stdout)[0];
  assert.equal(inspected.Config?.Labels?.['globalstack.resource-id'], resourceId.toLowerCase());
  assert.equal(inspected.Config?.Labels?.['globalstack.managed'], 'functions');
  assert.equal(inspected.Image, expectedImage); assert.equal(inspected.State?.Running, true);
  const logs = await exec('docker', ['logs', '--timestamps', ids[0]], { timeout: remaining(), maxBuffer: 8 * 1024 ** 2 });
  const content = JSON.stringify({ stdout: logs.stdout, stderr: logs.stderr });
  await retainPrivate({ containerId: ids[0], dockerImageId: expectedImage, content });
  return { containerId: ids[0], dockerImageId: expectedImage, startedAt: inspected.State.StartedAt,
    logSha256: createHash('sha256').update(content).digest('hex'),
    startupMarkerObserved: /GLOBALSTACK_BAD_REVISION_STARTED=functions-entrypoint-v1(?:\r?\n|$)/.test(logs.stdout + '\n' + logs.stderr) };
}

export async function verifyNativeWorkerRetired({ containerId, deadline }) {
  assert.match(containerId, /^[a-f0-9]{64}$/);
  try {
    const prior = JSON.parse((await exec('docker', ['inspect', containerId], {
      timeout: Math.max(1, Math.min(10000, deadline - Date.now())), maxBuffer: 1024 ** 2 })).stdout)[0];
    assert.equal(prior.State?.Running, false, 'The previous application container is still running');
    return { verified: true, observation: 'prior container stopped' };
  } catch (error) {
    if (/No such (?:container|object)/i.test(String(error.stderr ?? ''))) return { verified: true, observation: 'prior container absent' };
    throw error;
  }
}

export async function verifyRollbackImageAncestry({ originalImage, badImage, defectSourceSha256 }) {
  for (const image of [originalImage, badImage]) assert.match(image, /^sha256:[a-f0-9]{64}$/);
  const inspect = async image => JSON.parse((await exec('docker', ['image', 'inspect', image], { timeout: 10000, maxBuffer: 1024 ** 2 })).stdout)[0];
  const original = await inspect(originalImage), bad = await inspect(badImage);
  assert.deepEqual(bad.RootFS.Layers.slice(0, -1), original.RootFS.Layers, 'Bad revision must derive from the exact original image');
  assert.notEqual(original.Id, bad.Id);
  assert.match(defectSourceSha256, /^[a-f0-9]{64}$/);
  const name = `gs-rollback-image-check-${randomUUID()}`;
  try {
    const checked = await exec('docker', ['run', '--rm', '--network', 'none', '--read-only', '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges', '--memory', '128m', '--pids-limit', '32', '--name', name,
      '--label', 'globalstack.managed=rollback-image-check', '--entrypoint', 'sha256sum', badImage, '/home/site/wwwroot/functions.mjs'],
    { timeout: 15000, maxBuffer: 65536 });
    assert.equal(checked.stdout.trim(), `${defectSourceSha256}  /home/site/wwwroot/functions.mjs`);
  } finally {
    try { await exec('docker', ['rm', '-f', name], { timeout: 10000, maxBuffer: 65536 }); }
    catch (error) { assert.match(String(error.stderr ?? ''), /No such (?:container|object)/i); }
  }
  return { originalDockerImageId: original.Id, badDockerImageId: bad.Id, sameParentLayers: true, addedLayers: 1, defectSourceSha256, packagedSourceVerified: true };
}
