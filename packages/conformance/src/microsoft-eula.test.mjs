import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { AzureSqlEngines } from '../../azure-data-plane/src/azure-sql-gateway.mjs';
import { createIsolatedServiceBusBackend } from '../../azure-data-plane/src/isolated-service-bus-backend.mjs';
import { microsoftEulaAccepted, microsoftEulas, microsoftEulaSetting } from '../../azure-data-plane/src/microsoft-eula.mjs';
import { renderOfficialEmulatorCompose } from '../../azure-data-plane/src/official-emulator-compose.mjs';
import { scenarios } from '../../../experiments/production-scenarios/regression/scenarios.mjs';

function withoutAcceptance(t) {
  const previous = process.env[microsoftEulaSetting];
  delete process.env[microsoftEulaSetting];
  t.after(() => { if (previous === undefined) delete process.env[microsoftEulaSetting]; else process.env[microsoftEulaSetting] = previous; });
}

test('only an explicit Y accepts the Microsoft license terms', () => {
  for (const value of ['Y', 'y', ' Y ']) assert.equal(microsoftEulaAccepted({ [microsoftEulaSetting]: value }), true);
  for (const value of [undefined, '', 'N', 'yes', '1', 'true']) assert.equal(microsoftEulaAccepted({ [microsoftEulaSetting]: value }), false);
});

test('SQL Server engines do not start until the license is accepted', async t => {
  withoutAcceptance(t);
  await assert.rejects(new AzureSqlEngines().startContainer('sql1'), error => error.code === 'GlobalStackMicrosoftEulaNotAccepted'
    && error.message.includes(microsoftEulas.sqlServer.url) && error.message.includes(`${microsoftEulaSetting}=Y`));
});

test('the isolated Service Bus backend names both licenses before creating anything', async t => {
  withoutAcceptance(t);
  const directory = mkdtempSync(join(tmpdir(), 'gs-eula-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  await assert.rejects(createIsolatedServiceBusBackend({ directory, queues: ['q'], dockerWorkloads: true }), error =>
    error.code === 'GlobalStackMicrosoftEulaNotAccepted'
      && error.message.includes(microsoftEulas.serviceBusEmulator.url) && error.message.includes(microsoftEulas.sqlServer.url));
});

test('the generated emulator compose file never accepts a license by default', () => {
  const services = Object.values(parse(renderOfficialEmulatorCompose()).services);
  const values = services.map(service => service.environment?.ACCEPT_EULA).filter(Boolean);
  assert.ok(values.length >= 4);
  for (const value of values) assert.equal(value, `\${${microsoftEulaSetting}:-N}`);
});

test('scenarios that start SQL Server declare its license', () => {
  assert.deepEqual(scenarios.find(item => item.name === 'support-agent').microsoftEulas, [microsoftEulas.sqlServer]);
});
