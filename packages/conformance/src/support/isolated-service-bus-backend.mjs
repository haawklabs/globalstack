import { checkBridgePolicy } from '../../../azure-data-plane/src/bridge-policy.mjs';
import { internalBridgeArgs, workloadOwnerArgs } from '../../../azure-data-plane/src/workload-owner.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { ServiceBusClient } from '@azure/service-bus';
import { DockerWorkloadsDisabledError, dockerWorkloadsEnabled, requireFreeDisk } from '../../../azure-data-plane/src/docker-workloads.mjs';
import { microsoftEulas, requireMicrosoftEula } from '../../../azure-data-plane/src/microsoft-eula.mjs';
import { messagingEmulatorImages } from '../../../azure-data-plane/src/messaging-emulators.mjs';

const exec = promisify(execFile);
export const serviceBusBackendImages = Object.freeze({ broker: messagingEmulatorImages.serviceBus, sql: messagingEmulatorImages.sql });

// Each backend owns exactly two containers and one private network. It never
// stops shared Compose projects or exposes its SAS credential to a workload.
export async function createIsolatedServiceBusBackend({ directory, queues, timeoutMs = 180000, dockerWorkloads = dockerWorkloadsEnabled() }) {
  if (!dockerWorkloads) throw new DockerWorkloadsDisabledError('The isolated Service Bus backend');
  requireMicrosoftEula([microsoftEulas.serviceBusEmulator, microsoftEulas.sqlServer]);
  assert.ok(Array.isArray(queues) && queues.length > 0 && queues.length <= 50
    && new Set(queues).size === queues.length && queues.every(name => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,259}$/.test(name)));
  assert.ok(Number.isSafeInteger(timeoutMs) && timeoutMs >= 1000 && timeoutMs <= 300000);
  const deadline = Date.now() + timeoutMs;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await requireFreeDisk(directory);
  const prefix = `gs-bus-${randomBytes(6).toString('hex')}`, network = `${prefix}-net`;
  const names = [`${prefix}-sql`, `${prefix}-broker`], owned = [];
  const password = 'Gs!' + randomBytes(24).toString('hex');
  let networkCreated = false, client, disposed = false, cleaning = false, stage = 'config';
  const directoryPath = resolve(directory), config = resolve(directoryPath, `${prefix}-config.json`);
  const docker = async (args, options = {}) => (await exec('docker', args, {
    timeout: cleaning ? 30000 : Math.max(1, Math.min(30000, deadline - Date.now())), maxBuffer: 65536, ...options })).stdout;
  async function dispose() {
    if (disposed) return;
    cleaning = true;
    const errors = [];
    if (client) try {
      let timer;
      try { await Promise.race([client.close(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Backend client close timed out')), 5000); })]); }
      finally { clearTimeout(timer); }
    } catch (error) { errors.push(error); }
    for (const name of [...owned].reverse()) {
      try { await docker(['rm', '-f', name]); }
      catch (error) { if (!String(error.stderr ?? '').includes('No such container')) errors.push(error); }
    }
    if (networkCreated) try { await docker(['network', 'rm', network]); }
    catch (error) { if (!String(error.stderr ?? '').includes('not found')) errors.push(error); }
    await rm(config, { force: true });
    if (errors.length) throw new AggregateError(errors, 'Isolated Service Bus cleanup incomplete');
    disposed = true;
  }
  try {
    await mkdir(directoryPath, { recursive: true, mode: 0o700 });
    await writeFile(config, JSON.stringify({ UserConfig: { Namespaces: [{ Name: 'sbemulatorns',
      Queues: queues.map(Name => ({ Name, Properties: { DeadLetteringOnMessageExpiration: true,
        DefaultMessageTimeToLive: 'PT1H', DuplicateDetectionHistoryTimeWindow: 'PT20S',
        ForwardDeadLetteredMessagesTo: '', ForwardTo: '', LockDuration: 'PT1M', MaxDeliveryCount: 3,
        RequiresDuplicateDetection: false, RequiresSession: false } })), Topics: [] }], Logging: { Type: 'Console' } } }),
    { mode: 0o644, flag: 'wx' });
    await checkBridgePolicy();
    stage = 'network'; networkCreated = true;
    await docker(['network', 'create', ...internalBridgeArgs(), '--label', 'globalstack.managed=service-bus', ...workloadOwnerArgs(), network], { timeout: Math.max(1, Math.min(30000, deadline - Date.now())) });
    stage = 'sql'; owned.push(names[0]);
    await docker(['run', '-d', '--name', names[0], '--network', network, '--network-alias', 'sql',
      '--label', 'globalstack.managed=service-bus', ...workloadOwnerArgs(), '--memory', '4g', '-e', 'ACCEPT_EULA=Y', '-e', 'MSSQL_SA_PASSWORD',
      serviceBusBackendImages.sql], { env: { ...process.env, MSSQL_SA_PASSWORD: password } });
    stage = 'broker'; owned.push(names[1]);
    await docker(['run', '-d', '--name', names[1], '--network', network,
      '--label', 'globalstack.managed=service-bus', ...workloadOwnerArgs(), '--memory', '1g',
      '-v', `${config}:/ServiceBus_Emulator/ConfigFiles/Config.json:ro`, '-e', 'SQL_SERVER=sql', '-e', 'MSSQL_SA_PASSWORD',
      '-e', 'ACCEPT_EULA=Y', '-e', 'SQL_WAIT_INTERVAL=5', '-e', 'EMULATOR_HTTP_PORT=5300', serviceBusBackendImages.broker],
    { env: { ...process.env, MSSQL_SA_PASSWORD: password } });
    stage = 'address'; const networks = JSON.parse(await docker(['inspect', '--format', '{{json .NetworkSettings.Networks}}', names[1]]));
    const address = networks[network]?.IPAddress;
    assert.match(address ?? '', /^\d{1,3}(?:\.\d{1,3}){3}$/);
    stage = 'readiness'; while (true) {
      try {
        const response = await fetch(`http://${address}:5300/health`, { signal: AbortSignal.timeout(1000), redirect: 'error' });
        await response.body?.cancel(); if (response.ok) break;
      } catch { /* Startup remains bounded by the operator deadline. */ }
      const running = (await docker(['inspect', '--format', '{{.State.Running}}', names[1]])).trim();
      assert.equal(running, 'true', 'Isolated broker exited during startup');
      assert.ok(Date.now() < deadline, 'Isolated Service Bus backend readiness deadline exceeded');
      await new Promise(done => setTimeout(done, 1000));
    }
    client = new ServiceBusClient(`Endpoint=sb://${address}:5672;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;`,
      { retryOptions: { maxRetries: 0, timeoutInMs: 10000 } });
    const senders = new Map();
    const validateQueue = queue => {
      const p = queue?.properties ?? {};
      return queue?.type?.toLowerCase() === 'microsoft.servicebus/namespaces/queues'
        && queues.includes(queue.name?.split('/').at(-1)) && p.defaultMessageTimeToLive === 'PT1H'
        && p.lockDuration === 'PT1M' && p.maxDeliveryCount === 3 && p.deadLetteringOnMessageExpiration === true
        && [undefined, false].includes(p.requiresSession) && [undefined, false].includes(p.requiresDuplicateDetection)
        && [undefined, false].includes(p.enablePartitioning) && !p.forwardTo && !p.forwardDeadLetteredMessagesTo
        && Object.keys(p).every(key => ['defaultMessageTimeToLive', 'lockDuration', 'maxDeliveryCount',
          'deadLetteringOnMessageExpiration', 'requiresSession', 'requiresDuplicateDetection', 'enablePartitioning',
          'forwardTo', 'forwardDeadLetteredMessagesTo', 'status', 'provisioningState'].includes(key));
    };
    return { images: serviceBusBackendImages, validateQueue, names: [...names], network,
      async send({ queueName, queueResource, messages, signal }) {
        assert.ok(!disposed && queues.includes(queueName) && validateQueue(queueResource), 'The deployed queue configuration is unsupported by this backend');
        if (!senders.has(queueName)) senders.set(queueName, client.createSender(queueName));
        await senders.get(queueName).sendMessages(messages, { abortSignal: signal });
      },
      createReceiver(queueName, options) { assert.ok(!disposed && queues.includes(queueName)); return client.createReceiver(queueName, options); },
      dispose };
  } catch (error) {
    try { await dispose(); } catch { throw Object.assign(new Error('Isolated Service Bus initialization cleanup failed'), { cleanup: dispose }); }
    throw new Error(`Isolated Service Bus backend initialization failed at ${stage}`);
  }
}
