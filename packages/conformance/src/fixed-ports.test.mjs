import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';

test('test processes that run at the same time never share a port', { timeout: 60000 }, async t => {
  const module = new URL('./support/fixed-ports.mjs', import.meta.url).href;
  // Every process gets the same process id, so all of them start with the same range.
  const source = `Object.defineProperty(process, 'pid', { value: 60 });
    const { fixedPorts } = await import(${JSON.stringify(module)});
    const [a, b] = await Promise.all([fixedPorts({ GLOBALSTACK_ARM_PORT: '0', GLOBALSTACK_TLS_PORT: 'off' }), fixedPorts({ GLOBALSTACK_ARM_PORT: '0' })]);
    console.log(JSON.stringify([a.GLOBALSTACK_TLS_PORT, a.GLOBALSTACK_ARM_PORT, b.GLOBALSTACK_ARM_PORT]));
    process.stdin.resume();`;
  const children = Array.from({ length: 4 }, () => spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: ['pipe', 'pipe', 'inherit'] }));
  t.after(() => children.forEach(child => child.kill()));
  const answers = await Promise.all(children.map(async child => JSON.parse(String((await once(child.stdout, 'data'))[0]))));
  assert.deepEqual(answers.map(answer => answer[0]), Array(4).fill('off'));
  const ports = answers.flatMap(answer => answer.slice(1)).map(Number);
  assert.equal(new Set(ports).size, 8);
  assert.ok(ports.every(port => port > 20000 && port < 32000));
});
