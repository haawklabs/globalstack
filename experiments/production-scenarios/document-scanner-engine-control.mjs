import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { azureCli, azureDockerArguments } from './azure-session.mjs';
import { combinedDocumentScope } from './document-combined-cleanup.mjs';

const exec = promisify(execFile);
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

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

export async function azureScannerControlTarget({ manifest, imageReference, readApp, expected, deadline }) {
  assert.ok(Number.isFinite(deadline) && deadline > Date.now());
  const remaining = () => { const value = deadline - Date.now(); assert.ok(value > 0, 'Azure engine control deadline exhausted'); return value; };
  const scope = combinedDocumentScope(manifest), appName = `gs${manifest.runId}-scanner`;
  assert.match(imageReference, new RegExp(`^gs${manifest.runId}images\\.azurecr\\.io/scanner@sha256:[a-f0-9]{64}$`));
  const response = await readApp({ deadline }); remaining(); assert.equal(response.status, 200);
  const app = response.body; assert.equal(app.id.toLowerCase(), scope.c.app.toLowerCase()); assert.equal(app.tags?.run, manifest.runId);
  assert.equal(app.properties?.configuration?.activeRevisionsMode, 'Single');
  const template = app.properties?.template; assert.equal(template?.containers?.length, 1);
  assert.equal(template.containers[0].name, 'scanner'); assert.equal(template.containers[0].image, imageReference);
  assert.equal(template.scale?.minReplicas, 1); assert.equal(template.scale?.maxReplicas, 1);
  const revision = expected?.revision ?? app.properties.latestReadyRevisionName; assert.ok(typeof revision === 'string' && revision.startsWith(`${appName}--`));
  assert.equal(app.properties.latestRevisionName, revision, 'Owned scanner revision changed');
  const replicas = azureCli(manifest.config, ['containerapp', 'replica', 'list', '--resource-group', manifest.group,
    '--name', appName, '--revision', revision], { timeoutMs: Math.min(30000, remaining()) });
  remaining(); assert.ok(Array.isArray(replicas) && replicas.length === 1);
  const replica = replicas[0].name; assert.ok(typeof replica === 'string' && replica.startsWith(`${revision}-`));
  if (expected?.replica) assert.equal(replica, expected.replica, 'Owned scanner replica changed');
  return { appName, revision, replica };
}

export async function signalAzureScannerEngine({ manifest, imageReference, readApp, action, expected, deadline, retainPrivate = async () => {} }) {
  const { appName, revision, replica } = await azureScannerControlTarget({ manifest, imageReference, readApp, expected, deadline });
  const remaining = () => { const value = deadline - Date.now(); assert.ok(value > 0, 'Azure engine control deadline exhausted'); return value; };
  const command = await signalArguments(action, expected);
  const transfer = scannerConsoleInput({ ...command, nonce: randomUUID() });
  const captureId = randomUUID();
  const name = `gs-engine-console-${manifest.runId}-${captureId.slice(0, 8)}`;
  const args = azureDockerArguments(manifest.config, ['containerapp', 'exec', '--resource-group', manifest.group,
    '--name', appName, '--revision', revision, '--replica', replica, '--container', 'scanner', '--command', 'sh']);
  args.splice(1, 0, '-i', '-t', '--name', name, '--label', 'globalstack.managed=operator-console', '--label', `globalstack.capture-id=${captureId}`);
  let output, consoleChild;
  try {
    const operationDeadline = Math.min(deadline, Date.now() + 45000);
    const execution = exec('script', ['--quiet', '--return', '--command', ['docker', ...args].map(quote).join(' '), '/dev/null'],
      { timeout: operationDeadline - Date.now(), maxBuffer: 1024 * 1024 });
    const child = execution.child; consoleChild = child;
    let observed = '', sent = false, exiting = false, transferError;
    let sending = Promise.resolve();
    child.stdin.on('error', error => { transferError ??= error; });
    child.stdout.on('data', chunk => {
      observed += chunk.toString();
      const connected = observed.split(/\r*\n/).some(line => line.includes('Successfully connected to container:')
        && line.includes("'scanner'") && line.includes(`'${revision}'`) && line.includes(`'${replica}'`));
      if (connected && !sent) {
        sent = true;
        sending = (async () => {
          // Pacing avoids terminal canonical-buffer loss on the remote console.
          for (const line of transfer.lines) {
            assert.ok(Date.now() < operationDeadline, 'Scanner console transfer deadline exhausted');
            await new Promise((resolve, reject) => child.stdin.write(`${line}\n`, error => error ? reject(error) : resolve()));
            await new Promise(resolve => setTimeout(resolve, 40));
          }
        })().catch(error => { transferError = error; child.kill('SIGTERM'); });
      }
      if (!exiting && observed.split(/\r*\n/).includes(transfer.receipt) && /^GLOBALSTACK_ENGINE_STATE=\{[^\r\n]+\}\r*$/m.test(observed)) {
        exiting = true;
        child.stdin.end('exit\n');
      }
    });
    const executed = await execution;
    await sending;
    output = executed.stdout; await retainPrivate({ action, revision, replica, stdout: executed.stdout, stderr: executed.stderr });
    if (transferError) throw transferError;
    assert.ok(sent && exiting && observed.split(/\r*\n/).filter(line => line === transfer.receipt).length === 1,
      'Exactly one verified scanner source execution is required');
  } catch (error) {
    await retainPrivate({ action, revision, replica, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') });
    throw new Error('The owned Azure scanner console command failed; inspect private evidence');
  } finally {
    consoleChild?.stdin.destroy();
    try {
      const owned = JSON.parse((await exec('docker', ['inspect', name], { timeout: 10000, maxBuffer: 262144 })).stdout)[0];
      assert.equal(owned.Config?.Labels?.['globalstack.managed'], 'operator-console');
      assert.equal(owned.Config?.Labels?.['globalstack.capture-id'], captureId);
      await exec('docker', ['rm', '-f', name], { timeout: 10000, maxBuffer: 65536 });
    } catch (error) { assert.ok(/No such (?:container|object)/i.test(String(error.stderr ?? '')), 'Operator console cleanup remains unverified'); }
  }
  remaining(); return { ...parseScannerEngineObservation(output, action), target: 'azure', revision, replica,
    imageReference, operatorSourceSha256: command.sourceSha256 };
}
