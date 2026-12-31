import { lstatSync, mkdirSync, statSync } from 'node:fs';
import { enableCompileCache } from 'node:module';
import { isAbsolute, join } from 'node:path';

const onlyUserWrites = stats => stats.isDirectory() && stats.uid === process.getuid() && (stats.mode & 0o022) === 0;

/**
 * The folder for compiled code, created when missing, or null when there is no safe one. Node runs what it finds there,
 * so the folder and the ones above it up to the home directory must belong to this user and be writable by nobody else.
 */
export function compileCacheFolder(env = process.env) {
  // Windows has no owner and mode to check. With NODE_COMPILE_CACHE set, Node has already opened the user's folder.
  if (!process.getuid || env.NODE_COMPILE_CACHE || env.NODE_DISABLE_COMPILE_CACHE !== undefined || !isAbsolute(env.HOME ?? '')) return null;
  try {
    let folder = env.HOME;
    if (!onlyUserWrites(statSync(folder))) return null;
    for (const name of ['.globalstack', 'compile-cache']) {
      folder = join(folder, name);
      try { mkdirSync(folder, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      if (!onlyUserWrites(lstatSync(folder))) return null;
    }
    return folder;
  } catch { return null; }
}

/** Keeps compiled code between starts, so that later starts are faster. Does nothing without a safe folder. */
export function useCompileCache() {
  const folder = compileCacheFolder();
  if (folder) enableCompileCache(folder);
}
