import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { scannerConsoleInput, parseScannerEngineObservation } from './document-scanner-engine-control.mjs';

const state = { pid: 22, startTicks: 123, commandSha256: 'a'.repeat(64), state: 'S', action: 'inspect', socketReady: true };

test('console transfer executes the exact hashed source and preserves the signal payload', () => {
  const payload = JSON.stringify({ action: 'inspect' });
  const source = Buffer.from("import json,sys\nprint('GLOBALSTACK_ENGINE_STATE='+json.dumps({**json.loads(sys.argv[1]),'pid':22,'startTicks':123,'commandSha256':'a'*64,'state':'S','socketReady':True}),flush=True)\n" + '# padding\n'.repeat(1200));
  const transfer = scannerConsoleInput({ source, payload, nonce: randomUUID() });
  assert.ok(transfer.lines.every(line => Buffer.byteLength(line) < 1024));
  assert.ok(!transfer.lines.join('\n').includes(transfer.receipt), 'Input echo cannot supply the receipt');
  const output = execFileSync('sh', [], { input: transfer.lines.slice(1).join('\n') + '\n', encoding: 'utf8' });
  assert.equal(output.split('\n').filter(line => line === transfer.receipt).length, 1);
  assert.deepEqual(parseScannerEngineObservation(output, 'inspect'), state);
});

test('altered transferred source fails before execution', () => {
  const transfer = scannerConsoleInput({ source: Buffer.from("print('must-not-execute')"), payload: '{}', nonce: randomUUID() });
  const altered = transfer.lines.slice(1).map(line => line.startsWith("  '") ? "  'cGFzcw=='" : line);
  assert.throws(() => execFileSync('sh', [], { input: altered.join('\n') + '\n', stdio: ['pipe', 'pipe', 'pipe'] }));
});

test('terminal echoes and duplicate engine observations cannot qualify', () => {
  const line = `GLOBALSTACK_ENGINE_STATE=${JSON.stringify(state)}`;
  assert.throws(() => parseScannerEngineObservation(`print('${line}')\n`, 'inspect'));
  assert.throws(() => parseScannerEngineObservation(`${line}\n${line}\n`, 'inspect'));
  assert.deepEqual(parseScannerEngineObservation(`${line}\r\r\n`, 'inspect'), state);
});

test('action mismatch cannot qualify as the requested engine operation', () => {
  assert.throws(() => parseScannerEngineObservation(`GLOBALSTACK_ENGINE_STATE=${JSON.stringify(state)}\n`, 'pause'));
});
