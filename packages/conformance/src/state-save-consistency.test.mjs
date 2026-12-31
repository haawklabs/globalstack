import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createStateDirectory } from '../../core/src/state-directory.mjs';
import { parseState, serializeState } from '../../core/src/state-format.mjs';

test('the bytes saved and the change detector use the same point in time', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gs-save-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new ResourceStore();
  const item = { id: 'a', name: 'a', type: 'Test.Provider/items', properties: { label: 'quoted "雪" }' } };
  store.resources.set('a', item);
  const planes = { storage: [{ name: 'one', contents: { value: 1 } }] };
  let first = true;
  const state = createStateDirectory({ store, directory, contents: { export() {
    if (first) {
      first = false;
      queueMicrotask(() => {
        item.properties.label = 'later';
        planes.storage[0].contents.value = 2;
      });
    }
    return planes;
  } } });
  const expected = structuredClone(serializeState(store, { dataPlanes: planes }));
  assert.equal(await state.save(), true);
  const saved = parseState(await readFile(state.file, 'utf8'));
  assert.ok(Number.isFinite(Date.parse(saved.savedAt)));
  assert.deepEqual(saved, { ...expected, savedAt: saved.savedAt });
  assert.equal(await state.save(), true);
  const next = parseState(await readFile(state.file, 'utf8'));
  assert.deepEqual(next, serializeState(store, { dataPlanes: planes, savedAt: next.savedAt }));
  assert.equal(await state.save(), false);
});
