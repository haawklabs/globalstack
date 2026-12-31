import { UsageError } from './cli.mjs';
import { callInstance } from './management-client.mjs';

const actions = { save: 'PUT', restore: 'POST', delete: 'DELETE', list: 'GET' };

/** Runs `globalstack snapshot <save|restore|delete> <name>` or `globalstack snapshot list`. */
export async function snapshot(values, { stdout, stderr }, [action, name, ...extra]) {
  if (!Object.hasOwn(actions, action ?? '') || (action === 'list') !== (name === undefined) || extra.length) {
    throw new UsageError('Use "globalstack snapshot save <name>", "restore <name>", "delete <name>" or "globalstack snapshot list".');
  }
  const path = `/_globalstack/snapshots${name === undefined ? '' : `/${encodeURIComponent(name)}`}${action === 'restore' ? '/restore' : ''}`;
  const result = await callInstance(values, path, { method: actions[action], action: `Snapshot ${action}` }, stderr);
  if (!result) return 2;
  if (action === 'list') {
    stdout.write(result.count ? result.value.map(item => `${item.name}  ${item.createdAt}  ${item.resources} resources  ${item.sizeBytes} bytes\n`).join('') : 'No snapshots.\n');
  } else if (action === 'save') {
    stdout.write(`${result.replaced ? 'Replaced' : 'Saved'} snapshot ${name} with ${result.resources} resources. It is kept in the memory of the instance until that stops.\n`);
  } else if (action === 'restore') {
    stdout.write(`Restored snapshot ${name} with ${result.resources} resources. A snapshot does not hold:\n${result.notCaptured.map(item => `  - ${item}\n`).join('')}`);
  } else stdout.write(`Deleted snapshot ${name}.\n`);
  return 0;
}
