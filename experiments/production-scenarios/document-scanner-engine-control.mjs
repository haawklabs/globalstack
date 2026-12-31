import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export function parseScannerEngineObservation(text, action) {
  const matches = [...text.matchAll(/^GLOBALSTACK_ENGINE_STATE=(\{[^\r\n]+\})\r*$/gm)];
  assert.equal(matches.length, 1, 'One actual engine observation is required');
  const state = JSON.parse(matches[0][1]);
  assert.equal(state.action, action); assert.ok(Number.isSafeInteger(state.pid) && state.pid >= 2);
  assert.ok(Number.isSafeInteger(state.startTicks) && state.startTicks > 0);
  assert.match(state.commandSha256, /^[a-f0-9]{64}$/); assert.match(state.state, /^[RSDTtZI]$/);
  assert.equal(typeof state.socketReady, 'boolean');
  return { pid: state.pid, startTicks: state.startTicks, state: state.state, commandSha256: state.commandSha256,
    action: state.action, socketReady: state.socketReady };
}

async function signalArguments(action, expected) {
  assert.ok(['inspect', 'pause', 'resume'].includes(action));
  if (action !== 'inspect') parseScannerEngineObservation(`GLOBALSTACK_ENGINE_STATE=${JSON.stringify({ ...expected, action })}`, action);
  const source = await readFile(new URL('./operator/scanner_engine_signal.py', import.meta.url));
  const payload = JSON.stringify({ action, ...(expected ? { expected: { pid: expected.pid, startTicks: expected.startTicks,
    commandSha256: expected.commandSha256 } } : {}) });
  // Only fixed repository code and an allowlisted signal payload enter the container.
  const code = `import base64,sys;sys.argv=['scanner-engine',base64.b64decode('${Buffer.from(payload).toString('base64')}').decode()];exec(compile(base64.b64decode('${source.toString('base64')}'),'scanner-engine','exec'))`;
  return { source, payload, args: ['python3', '-c', code], sourceSha256: createHash('sha256').update(source).digest('hex') };
}

export async function signalNativeScannerEngine({ resourceId, expectedImage, action, expected, deadline }) {
  assert.ok(Number.isFinite(deadline) && deadline > Date.now()); assert.match(expectedImage, /^sha256:[a-f0-9]{64}$/);
  assert.match(resourceId, /^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft.App\/containerApps\/gs[a-f0-9]{12}-scanner$/i);
  const remaining = () => { const value = deadline - Date.now(); assert.ok(value > 0, 'Native engine control deadline exhausted'); return value; };
  const listed = await exec('docker', ['ps', '-q', '--no-trunc', '--filter', `label=globalstack.resource-id=${resourceId.toLowerCase()}`],
    { timeout: Math.min(10000, remaining()), maxBuffer: 65536 });
  const ids = listed.stdout.trim().split('\n').filter(Boolean); assert.equal(ids.length, 1, 'Exactly one owned scanner container is required');
  const inspected = JSON.parse((await exec('docker', ['inspect', ids[0]], { timeout: Math.min(10000, remaining()), maxBuffer: 262144 })).stdout)[0];
  assert.equal(inspected.Config?.Labels?.['globalstack.managed'], 'container-app');
  assert.equal(inspected.Config?.Labels?.['globalstack.resource-id'], resourceId.toLowerCase());
  if (expected?.containerId) assert.equal(inspected.Id, expected.containerId, 'Owned scanner container changed');
  assert.equal(inspected.Image, expectedImage); assert.equal(inspected.State?.Running, true);
  assert.match(inspected.Name, /^\/gs-container-app-[a-f0-9-]+$/);
  const command = await signalArguments(action, expected);
  const executed = await exec('docker', ['exec', ids[0], ...command.args], { timeout: Math.min(15000, remaining()), maxBuffer: 65536 });
  remaining(); return { ...parseScannerEngineObservation(executed.stdout, action), target: 'globalstack',
    containerId: ids[0], dockerImageId: expectedImage, operatorSourceSha256: command.sourceSha256 };
}

export function scannerConsoleInput({ source, payload, nonce }) {
  assert.ok(Buffer.isBuffer(source) && source.length > 0);
  assert.match(nonce, /^[a-f0-9-]{36}$/);
  const sourceSha256 = createHash('sha256').update(source).digest('hex');
  const payloadSha256 = createHash('sha256').update(payload).digest('hex');
  const chunks = source.toString('base64').match(/.{1,512}/g);
  const input = ["stty -echo", "python3 - <<'GS_ENGINE_SOURCE'", 'import base64,hashlib,sys',
    'source=base64.b64decode(', ...chunks.map(chunk => `  '${chunk}'`), ')',
    `assert hashlib.sha256(source).hexdigest() == '${sourceSha256}'`,
    `payload=base64.b64decode('${Buffer.from(payload).toString('base64')}')`,
    `assert hashlib.sha256(payload).hexdigest() == '${payloadSha256}'`,
    "sys.argv=['scanner-engine',payload.decode()]",
    // Keep the receipt out of terminal input echoes. It proves the received source was verified.
    `print('\\nGLOBALSTACK_'+'OPERATOR_TRANSFER='+'${nonce}:${sourceSha256}:${payloadSha256}',flush=True)`,
    "exec(compile(source,'scanner-engine','exec'))", 'GS_ENGINE_SOURCE'];
  assert.ok(input.every(line => Buffer.byteLength(line) < 1024), 'Console lines must fit terminal input limits');
  return { lines: input, receipt: `GLOBALSTACK_OPERATOR_TRANSFER=${nonce}:${sourceSha256}:${payloadSha256}` };
}
