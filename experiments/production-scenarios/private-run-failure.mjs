import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

// Exception text can contain secrets. This diagnostic belongs only in the
// operator's private run directory, never in the public failure summary.
export async function retainPrivateRunFailure(directory, error, stage, target) {
  const seen = new Set();
  const describe = (value, depth = 0) => {
    if (!value || depth > 4 || seen.has(value)) return { truncated: true };
    seen.add(value);
    return { name: String(value.name ?? 'Error').slice(0, 128),
      code: typeof value.code === 'string' ? value.code.slice(0, 128) : Number.isInteger(value.code) ? value.code : undefined,
      status: Number.isInteger(value.status) ? value.status : undefined,
      message: String(value.message ?? '').slice(0, 8192),
      stack: typeof value.stack === 'string' ? value.stack.slice(0, 16384) : undefined,
      ...(value.cause ? { cause: describe(value.cause, depth + 1) } : {}),
      ...(Array.isArray(value.errors) ? { errors: value.errors.slice(0, 8).map(item => describe(item, depth + 1)) } : {}) };
  };
  const root = resolve(directory, 'failures.private');
  await mkdir(root, { recursive: true, mode: 0o700 });
  await writeFile(resolve(root, `${randomUUID()}.json`), JSON.stringify({ stage, target, failure: describe(error) }),
    { mode: 0o600, flag: 'wx' });
}
