import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes, createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, rm, readdir, statfs } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import rhea from 'rhea';
import { workloadOwnerArgs } from '../../packages/azure-data-plane/src/workload-owner.mjs';
import { createCorePeekLockClient } from './service-bus-core-lock-client.mjs';

const exec = promisify(execFile);
export const durableServiceBusImage = 'apache/artemis@sha256:69feac4bc8f736f2fefeb58312858f97cd8eb6b483aa69952529cb20b78da9d3';
export const durableServiceBusMinFreeGiB = 41;
// The broker's client libraries are compiled for this release.
export const durableServiceBusJdk = 17;
// Options of the user's own Java work can contradict the arguments, and Java echoes them before its version.
export const withoutJavaOptions = env => ({ ...env, JAVA_TOOL_OPTIONS: undefined, _JAVA_OPTIONS: undefined, JDK_JAVA_OPTIONS: undefined, JDK_JAVAC_OPTIONS: undefined });
// A newer javac must still write classes that the oldest accepted java loads.
export const brokerClientCompileArgs = (classpath, output, sources) =>
  ['--release', String(durableServiceBusJdk), '-proc:none', '-cp', classpath, '-d', output, ...sources];

// Operator-owned adaptation uses a persistent broker outside worker lifetimes.
// Application settings keep the Azure hostname and managed-identity flow.
export async function createDurableNativeServiceBusBackend({ directory, namespaceId, queueName = 'document-failures', resourceStore, timeoutMs = 180000 }) {
  assert.match(namespaceId, /^\/subscriptions\/[a-f0-9-]{36}\/resourceGroups\/[^/]+\/providers\/Microsoft\.ServiceBus\/namespaces\/[a-z0-9-]+$/i);
  assert.match(queueName, /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,239}$/);
  assert.ok(Number.isInteger(timeoutMs) && timeoutMs >= 30000 && timeoutMs <= 300000);
  const namespaceResource = resourceStore?.resources.get(namespaceId.toLowerCase());
  const queueResource = resourceStore?.resources.get(`${namespaceId}/queues/${queueName}`.toLowerCase());
  assert.ok(namespaceResource && queueResource, 'Backend requires existing ARM resources');
  const lifetimeCurrent = () => resourceStore.resources.get(namespaceId.toLowerCase()) === namespaceResource
    && resourceStore.resources.get(`${namespaceId}/queues/${queueName}`.toLowerCase()) === queueResource;
  const root = resolve(directory); await mkdir(root, { recursive: true, mode: 0o700 });
  const disk = await statfs(root); assert.ok(disk.bavail * disk.bsize >= durableServiceBusMinFreeGiB * 1024 ** 3, `At least ${durableServiceBusMinFreeGiB} GiB free disk is required`);
  const ownership = randomBytes(24).toString('hex');
  const suffix = randomBytes(6).toString('hex'), name = `gs-document-bus-${suffix}`, network = `${name}-net`, volume = `${name}-data`;
  const credentials = { ARTEMIS_USER: 'pilot', ARTEMIS_PASSWORD: randomBytes(32).toString('base64url') };
  const deadline = Date.now() + timeoutMs, clients = [], sends = new Set();
  let containerOwned = false, networkOwned = false, volumeOwned = false, disposed = false, cleaning = false, host;
  const report = { image: durableServiceBusImage, namespaceId, queueName, startupCompleted: false, cleanupVerified: false,
    scope: 'Native operator-configured durable backend. No complete Service Bus or Azure parity claim.' };
  const docker = async (args, options = {}) => exec('docker', args, { timeout: cleaning ? 30000 : Math.max(1, Math.min(30000, deadline - Date.now())), maxBuffer: 1024 ** 2, ...options });
  const wait = ms => new Promise(done => setTimeout(done, ms));
  const retain = capture => writeFile(resolve(root, `core-session-${randomBytes(6).toString('hex')}.private.json`), JSON.stringify(capture), { mode: 0o600, flag: 'wx' });
  async function dispose() {
    if (disposed) return;
    cleaning = true; const errors = [];
    for (const send of sends) send.abort();
    for (const client of clients) try { await client.dispose(); } catch (error) { errors.push(error); }
    for (const [kind, owned, id] of [['container', containerOwned, name], ['network', networkOwned, network], ['volume', volumeOwned, volume]]) {
      if (!owned) continue;
      try {
        const inspected = JSON.parse((await docker(kind === 'container' ? ['inspect', id] : [kind, 'inspect', id])).stdout)[0];
        const labels = kind === 'container' ? inspected.Config?.Labels : inspected.Labels;
        assert.equal(labels?.['globalstack.owner-instance'], ownership, 'Refuse to delete an unowned broker resource');
        await docker(kind === 'container' ? ['rm', '-f', id] : [kind, 'rm', id]);
      }
      catch (error) { if (!/no such|not found/i.test(String(error.stderr ?? ''))) errors.push(error); }
      try {
        await docker(kind === 'container' ? ['inspect', id] : [kind, 'inspect', id]);
        errors.push(Error(`Owned broker ${kind} still exists`));
      } catch (error) { if (!/no such|not found/i.test(String(error.stderr ?? ''))) errors.push(error); }
    }
    await rm(resolve(root, 'client.private'), { recursive: true, force: true });
    await rm(resolve(root, 'broker.private.xml'), { force: true });
    report.cleanupVerified = errors.length === 0;
    if (errors.length) report.cleanupErrors = errors.map(error => ({ name: error.name, message: String(error.message).slice(0,512) }));
    await writeFile(resolve(root, 'backend-result.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
    if (errors.length) throw new AggregateError(errors, 'Native durable broker cleanup remains unverified');
    disposed = true;
  }
  async function waitStarted(since) {
    while (Date.now() < deadline) {
      const logs = await docker(['logs', ...(since ? ['--since', since] : []), name]);
      if (/AMQ221007/.test(logs.stdout)) return;
      const state = JSON.parse((await docker(['inspect', name])).stdout)[0].State;
      assert.equal(state.Running, true); await wait(500);
    }
    throw Error('Native broker startup deadline exhausted');
  }
  const validateQueue = queue => {
    const p = queue?.properties ?? {};
    return !disposed && !cleaning && lifetimeCurrent() && queue === queueResource && queue?.id?.toLowerCase() === `${namespaceId}/queues/${queueName}`.toLowerCase()
      && queue.type?.toLowerCase() === 'microsoft.servicebus/namespaces/queues'
      && p.defaultMessageTimeToLive === 'P7D' && p.lockDuration === 'PT1M' && p.maxDeliveryCount === 3
      && p.deadLetteringOnMessageExpiration === true && [undefined, false].includes(p.requiresSession)
      && [undefined, false].includes(p.requiresDuplicateDetection) && [undefined, false].includes(p.enablePartitioning)
      && !p.forwardTo && !p.forwardDeadLetteredMessagesTo
      && Object.keys(p).every(key => ['defaultMessageTimeToLive', 'lockDuration', 'maxDeliveryCount', 'deadLetteringOnMessageExpiration',
        'requiresSession', 'requiresDuplicateDetection', 'enablePartitioning', 'forwardTo', 'forwardDeadLetteredMessagesTo', 'status', 'provisioningState'].includes(key));
  };
  try {
    await docker(['image', 'inspect', durableServiceBusImage]);
    await writeFile(resolve(root, 'private-cleanup.json'), JSON.stringify({ name, network, volume, ownership }), { mode: 0o600, flag: 'wx' });
    networkOwned = true; await docker(['network', 'create', '--internal', ...workloadOwnerArgs(), '--label', 'globalstack.managed=document-service-bus', '--label', `globalstack.owner-instance=${ownership}`, network]);
    volumeOwned = true; await docker(['volume', 'create', '--label', 'globalstack.managed=document-service-bus', '--label', `globalstack.owner-instance=${ownership}`, volume]);
    containerOwned = true;
    await docker(['run', '-d', '--pull', 'never', '--name', name, '--network', network,
      '--label', 'globalstack.managed=document-service-bus', '--label', `globalstack.owner-instance=${ownership}`, ...workloadOwnerArgs(), '--memory', '1g', '--pids-limit', '256', '--cpus', '1',
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '-e', 'ARTEMIS_USER', '-e', 'ARTEMIS_PASSWORD',
      '-e', 'ANONYMOUS_LOGIN=false', '-v', `${volume}:/var/lib/artemis-instance`, durableServiceBusImage], { env: { ...process.env, ...credentials } });
    await waitStarted(); await docker(['stop', '-t', '15', name]);
    const configurationPath = resolve(root, 'broker.private.xml');
    await docker(['cp', `${name}:/var/lib/artemis-instance/etc/broker.xml`, configurationPath]);
    let config = await readFile(configurationPath, 'utf8');
    assert.ok(config.includes('<address-settings>') && config.includes('<addresses>'));
    config = config.replace('<address-settings>', `<address-settings><address-setting match="${queueName}"><max-expiry-delay>604800000</max-expiry-delay><dead-letter-address>${queueName}-dlq</dead-letter-address><expiry-address>${queueName}-dlq</expiry-address><max-delivery-attempts>3</max-delivery-attempts></address-setting>`)
      .replace('<addresses>', `<addresses><address name="${queueName}"><anycast><queue name="${queueName}"><durable>true</durable></queue></anycast></address><address name="${queueName}-dlq"><anycast><queue name="${queueName}-dlq"><durable>true</durable></queue></anycast></address>`);
    assert.ok(!config.includes('<journal-sync-transactional>'));
    config = config.replace(/(<journal-type>[^<]+<\/journal-type>)/, '$1<journal-sync-transactional>true</journal-sync-transactional>');
    assert.ok(config.includes('<journal-sync-transactional>true</journal-sync-transactional>'));
    await writeFile(configurationPath, config, { mode: 0o600 });
    await docker(['cp', configurationPath, `${name}:/var/lib/artemis-instance/etc/broker.xml`]);
    const since = new Date().toISOString(); await docker(['start', name]); await waitStarted(since);
    const info = JSON.parse((await docker(['inspect', name])).stdout)[0]; host = info.NetworkSettings.Networks[network].IPAddress;
    const clientDirectory = resolve(root, 'client.private'); await mkdir(clientDirectory, { mode: 0o700 });
    await docker(['cp', `${name}:/opt/artemis/lib`, clientDirectory]);
    const library = resolve(clientDirectory, 'lib');
    const sources = ['TransactionalMove.java', 'PreservedAmqpEnvelope.java', 'PeekLockSession.java']
      .map(file => fileURLToPath(new URL(`./fixtures/service-bus-core/${file}`, import.meta.url)));
    await exec('javac', brokerClientCompileArgs(`${library}/*`, clientDirectory, sources), { env: withoutJavaOptions(process.env), timeout: 30000, maxBuffer: 65536 });
    report.sourceFiles = await Promise.all(sources.map(async file => ({ file: file.split('/').at(-1), sha256: createHash('sha256').update(await readFile(file)).digest('hex') })));
    report.jars = await Promise.all((await readdir(library)).filter(file => file.endsWith('.jar')).sort().map(async file => ({ file, sha256: createHash('sha256').update(await readFile(resolve(library, file))).digest('hex') })));
    const client = queue => {
      const value = createCorePeekLockClient({ classpath: `${clientDirectory}:${library}/*`, host, queue, credentials,
        lockMs: 60000, maxLocks: 8, retainPrivate: retain }); clients.push(value); return value;
    };
    const source = client(queueName), deadLetter = client(`${queueName}-dlq`);
    await source.prewarm(5, { maintain: true }); await deadLetter.prewarm(1, { maintain: true });
    report.startupCompleted = true;
    return { validateQueue, report, dispose,
      async receive({ queueName: requested, queueResource, subQueue, signal }) {
        assert.equal(requested, queueName); assert.ok(validateQueue(queueResource));
        assert.ok(subQueue === undefined || subQueue === 'deadLetter');
        if (signal?.aborted) throw Error('Receive was cancelled before acquisition');
        const handle = await (subQueue ? deadLetter : source).receive();
        if (signal?.aborted && handle) { await handle.close(); return null; }
        return handle;
      },
      async send({ queueName: requested, queueResource, messages, signal }) {
        assert.equal(requested, queueName); assert.ok(validateQueue(queueResource));
        assert.equal(messages.length, 1, 'Atomic multi-message publication is not implemented by this backend');
        const input = messages[0]; assert.ok(Buffer.isBuffer(input.body) && input.body.length <= 256 * 1024);
        const controller = new AbortController(); sends.add(controller);
        const cancel = () => controller.abort(); signal?.addEventListener('abort', cancel, { once: true });
        try {
          await new Promise((done, fail) => {
            let connection, completed = false;
            const container = rhea.create_container({ reconnect: false });
            const finish = error => {
              if (completed) return; completed = true; clearTimeout(timer); controller.signal.removeEventListener('abort', aborted);
              connection?.close(); connection?.socket?.destroy(); error ? fail(error) : done();
            };
            const aborted = () => finish(Error('Broker send cancelled; acceptance is unconfirmed'));
            const timer = setTimeout(() => finish(Error('Broker send acknowledgement deadline exhausted')), 8000);
            controller.signal.addEventListener('abort', aborted, { once: true });
            if (signal?.aborted || controller.signal.aborted) { aborted(); return; }
            let sent = false;
            container.on('connection_open', context => context.connection.open_sender(queueName));
            container.on('sendable', context => {
              if (sent) return; sent = true;
              context.sender.send({ durable: true, message_id: input.messageId, correlation_id: input.correlationId,
                content_type: input.contentType, subject: input.subject, application_properties: input.applicationProperties,
                ...(input.timeToLive === undefined ? {} : { ttl: input.timeToLive }), body: input.body });
            });
            container.on('accepted', () => finish());
            for (const event of ['rejected', 'released', 'connection_error', 'sender_error', 'disconnected']) container.on(event, () => finish(Error('Broker send acceptance was not confirmed')));
            connection = container.connect({ host, port: 5672, username: credentials.ARTEMIS_USER, password: credentials.ARTEMIS_PASSWORD, reconnect: false });
          });
        } finally { signal?.removeEventListener('abort', cancel); sends.delete(controller); }
      },
      async readDeadLetter({ deadline: limit }) {
        assert.ok(lifetimeCurrent(), 'ARM lifetime changed');
        assert.ok(limit - Date.now() >= 15000, 'Independent broker read needs its bounded acquisition window');
        return deadLetter.receive();
      } };
  } catch (error) {
    report.failure = { name: error.name, code: typeof error.code === 'string' ? error.code : undefined };
    try { await dispose(); } catch (cleanup) { throw new AggregateError([error, cleanup], 'Broker initialization and cleanup failed'); }
    throw error;
  }
}
