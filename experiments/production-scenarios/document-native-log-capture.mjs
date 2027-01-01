import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';

const exec = promisify(execFile);
const hash = value => createHash('sha256').update(value).digest('hex');

// Raw streams remain private. Capture after a bounded graceful stop so no
// application output can arrive between the snapshot and container removal.
// Output that may have a gap is kept too, but only `complete` output can prove a trace.
export function createNativeRuntimeLogCapture({ directory, execute = exec }) {
  const captures = [];
  const retainLogs = async ({ name, resource, image }) => {
    const capture = { resourceId: resource.id, image, requestedAt: new Date().toISOString(), complete: false };
    captures.push(capture);
    try {
      assert.match(name, /^gs-(?:native|container-app)-[a-f0-9-]{36}$/);
      assert.match(image, /^sha256:[a-f0-9]{64}$/);
      const inspect = async () => JSON.parse((await execute('docker', ['inspect', name], { timeout: 10000, maxBuffer: 1024 ** 2 })).stdout)[0];
      const before = await inspect();
      assert.equal(before.Config?.Labels?.['globalstack.resource-id'], resource.id.toLowerCase());
      assert.ok(['functions', 'container-app'].includes(before.Config?.Labels?.['globalstack.managed']));
      assert.equal(before.Image, image); assert.equal(before.Config?.Tty, false);
      if (before.State.Running) await execute('docker', ['stop', '--time', '5', name], { timeout: 15000, maxBuffer: 65536 });
      const stopped = await inspect();
      assert.equal(stopped.Id, before.Id); assert.equal(stopped.State.Running, false);
      const streams = await execute('docker', ['logs', '--timestamps', name], { timeout: 15000, maxBuffer: 8 * 1024 ** 2 });
      const content = JSON.stringify({ stdout: streams.stdout, stderr: streams.stderr }, null, 2) + '\n';
      const root = resolve(directory); await mkdir(root, { recursive: true, mode: 0o700 });
      const file = `${name}.json`;
      await writeFile(resolve(root, file), content, { mode: 0o600, flag: 'wx' });
      // json-file has unlimited retention only when max-size is unset.
      // Docker rejects the documented default sentinel (-1) as an option.
      const log = before.HostConfig?.LogConfig;
      const gap = stopped.State.OOMKilled !== false ? 'The container ran out of memory'
        : log?.Type !== 'json-file' || log.Config?.['max-size'] !== undefined || log.Config?.mode !== 'blocking' ? 'The log driver can drop output' : undefined;
      Object.assign(capture, { complete: !gap, containerId: before.Id, file, sha256: hash(content), bytes: Buffer.byteLength(content),
        startedAt: stopped.State.StartedAt, finishedAt: stopped.State.FinishedAt,
        exitCode: stopped.State.ExitCode, forcedTerminationPossible: stopped.State.ExitCode === 137,
        applicationBufferFlushVerified: false, stdoutBytes: Buffer.byteLength(streams.stdout), stderrBytes: Buffer.byteLength(streams.stderr),
        ...(gap ? { failure: `${gap}, so the kept output may be incomplete` }
          : { collection: 'All unrotated stdout/stderr retained by blocking json-file driver, captured after stop without tail or since filtering. Application-buffer flushing is unverified.' }) });
    } catch {
      // Collection failure must never prevent decommissioning. It invalidates
      // log completeness and remains visible in the operator result.
      capture.failure = 'Complete owned runtime stream capture unavailable';
    }
    capture.completedAt = new Date().toISOString();
  };
  return { captures, retainLogs };
}
