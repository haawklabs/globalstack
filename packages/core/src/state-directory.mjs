import { constants } from 'node:fs';
import { access, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { restoreState, serializeState } from './state-format.mjs';

export const stateFileName = 'state.json';

/**
 * Saves a resource store to `<directory>/state.json` and loads it back. `contents` adds data-plane contents to each save;
 * the caller loads them from the returned document once the resources are registered.
 * A save writes a temporary file, flushes it and renames it over the old one, so a crash leaves the previous file intact.
 */
export function createStateDirectory({ store, directory, generator = null, contents = null }) {
  const file = join(directory, stateFileName);
  let lastSaved = null, timer = null, saving = Promise.resolve();

  /** Creates the directory if needed and checks that this process can write to it. Throws with the system error code. */
  async function ensureWritable() {
    await mkdir(directory, { recursive: true });
    await access(directory, constants.W_OK | constants.X_OK);
  }

  /** Loads the state file into the store. Returns the document, or null when there is no file yet. Throws StateFormatError. */
  async function load() {
    let text;
    try { text = await readFile(file, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    const document = restoreState(store, text);
    markSaved();
    return document;
  }

  const current = () => serializeState(store, { generator, dataPlanes: contents?.export() ?? null });

  /** Treats what is in memory now as saved. Call it after loading data-plane contents from the document. */
  function markSaved() { lastSaved = comparable(current()); }

  const comparable = ({ savedAt: _savedAt, ...document }) => JSON.stringify(document);

  /** Writes the state file when the store changed since the last save. Returns true when it wrote. Saves never overlap. */
  function save() {
    saving = saving.catch(() => {}).then(async () => {
      const document = current();
      const snapshot = comparable(document);
      if (snapshot === lastSaved) return false;
      // The snapshot is a nonempty JSON object. Attach only the timestamp
      // excluded from comparison. Store values may change during the first await.
      const text = `${snapshot.slice(0, -1)},"savedAt":${JSON.stringify(document.savedAt)}}\n`;
      await mkdir(directory, { recursive: true });
      const temporary = `${file}.${process.pid}.tmp`;
      const handle = await open(temporary, 'w', 0o600);
      try {
        await handle.writeFile(text);
        await handle.sync();
      } finally { await handle.close(); }
      try { await rename(temporary, file); }
      catch (error) { await rm(temporary, { force: true }); throw error; }
      lastSaved = snapshot;
      return true;
    });
    return saving;
  }

  /** Saves every `seconds` seconds. Zero or less disables the timer; save() still works. */
  function start(seconds, onError = () => {}) {
    stop();
    if (!(seconds > 0)) return;
    timer = setInterval(() => { save().catch(onError); }, seconds * 1000);
    timer.unref();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  /** Resolves when no save is in progress. */
  const idle = () => saving.catch(() => {});

  return { file, ensureWritable, load, markSaved, save, start, stop, idle };
}
