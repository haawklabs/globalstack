import { statfs as statFileSystem } from 'node:fs/promises';

export const DOCKER_WORKLOADS_ENV = 'GLOBALSTACK_ENABLE_DOCKER_WORKLOADS';

export function dockerWorkloadsEnabled(env = process.env) {
  return ['1', 'true'].includes(String(env[DOCKER_WORKLOADS_ENV] ?? '').trim().toLowerCase());
}

export function dockerWorkloadsDisabledMessage(feature) {
  return `${feature} runs containers through the host Docker socket, which gives host-root-equivalent access and is disabled by default. Set ${DOCKER_WORKLOADS_ENV}=1 on a trusted, disposable host to enable it.`;
}

export class DockerWorkloadsDisabledError extends Error {
  constructor(feature) {
    super(dockerWorkloadsDisabledMessage(feature));
    this.name = 'DockerWorkloadsDisabledError';
    this.code = 'DockerWorkloadsDisabled';
    this.status = 409;
  }

  toAzureError() {
    return { status: this.status, code: this.code, message: this.message };
  }
}

export const MIN_FREE_DISK_ENV = 'GLOBALSTACK_MIN_FREE_DISK_GIB';

/** Free disk, in bytes, that must remain before a container is started: GLOBALSTACK_MIN_FREE_DISK_GIB, default 2. */
export function minimumFreeDiskBytes(env = process.env) {
  const raw = env[MIN_FREE_DISK_ENV];
  if (raw === undefined || String(raw).trim() === '') return 2 * 1024 ** 3;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${MIN_FREE_DISK_ENV} must be a non-negative number of GiB, but it is "${raw}".`);
  return value * 1024 ** 3;
}

const gib = bytes => (bytes / 1024 ** 3).toFixed(1);

/** Rejects when the file system holding directory has less free space than the floor. A floor of 0 skips the check. */
export async function requireFreeDisk(directory, { statfs = statFileSystem, minimumFreeBytes = minimumFreeDiskBytes() } = {}) {
  if (!(minimumFreeBytes > 0)) return;
  const space = await statfs(directory);
  const free = space.bavail * space.bsize;
  if (free < minimumFreeBytes) {
    throw Object.assign(new Error(`Not enough free disk to start a container: ${gib(free)} GiB free, ${gib(minimumFreeBytes)} GiB required. `
      + `Free some space or lower ${MIN_FREE_DISK_ENV}.`), { code: 'InsufficientFreeDisk' });
  }
}
