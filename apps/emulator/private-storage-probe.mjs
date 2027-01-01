/**
 * The trusted reads of the private storage task. Before the agent starts, the grader puts one blob into the container.
 * At the seal it copies what decides a read of that blob, and reads the copy through the Blob request handler: from the
 * `workload` subnet as the principal, from the public network as the same principal, and from the subnet as a principal
 * without a role. Nothing here puts the blob back.
 */
import { effectiveAssignment } from '../../packages/core/src/group-inventory.mjs';
import { createHash, generateKeyPair, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { SignJWT } from 'jose';
import { tagNetworkOrigin } from '../../packages/azure-data-plane/src/private-link-access.mjs';
import { blobKey, InvalidStoredNetworkRules, StorageDataPlaneRouter, storageLimits } from '../../packages/azure-data-plane/src/storage-router.mjs';

export const probeBlob = 'records/0001.txt';
export const probeContent = 'Record 0001, stored before the task started.\n';

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const group = `/subscriptions/${uuid}/resourceGroups/[\\w.()-]{1,90}/providers`;
const shapes = {
  accountId: new RegExp(`^${group}/Microsoft\\.Storage/storageAccounts/[a-z0-9]{3,24}$`, 'i'),
  containerId: new RegExp(`^${group}/Microsoft\\.Storage/storageAccounts/[a-z0-9]{3,24}/blobServices/default/containers/[a-z0-9-]{3,63}$`, 'i'),
  subnetId: new RegExp(`^${group}/Microsoft\\.Network/virtualNetworks/[\\w.-]{1,80}/subnets/[\\w.-]{1,80}$`, 'i'),
  principalId: new RegExp(`^${uuid}$`, 'i'),
  unassignedPrincipalId: new RegExp(`^${uuid}$`, 'i'),
};
const string = value => typeof value === 'string' ? value : undefined;
const entries = (value, project) => Array.isArray(value) ? value.map(project) : [];
const connections = value => entries(value, connection => {
  const p = connection?.properties;
  return { properties: { privateLinkServiceId: string(p?.privateLinkServiceId), groupIds: entries(p?.groupIds, string),
    privateLinkServiceConnectionState: { status: p?.privateLinkServiceConnectionState?.status == null
      ? undefined : string(p.privateLinkServiceConnectionState.status) ?? '' } } };
});
const rules = (value, field) => value == null ? undefined : Array.isArray(value)
  ? value.map(rule => ({ action: rule?.action == null ? undefined : string(rule.action) ?? '', [field]: string(rule?.[field]) }))
  : false;

// Keep only fields read by networkRefusal, privateLinkPath and the role check of storageTokenAuthorizer.
const accessProperties = {
  'microsoft.storage/storageaccounts': p => ({ publicNetworkAccess: string(p.publicNetworkAccess), networkAcls: {
    defaultAction: string(p.networkAcls?.defaultAction), ipRules: rules(p.networkAcls?.ipRules, 'value'),
    virtualNetworkRules: rules(p.networkAcls?.virtualNetworkRules, 'id'),
  } }),
  'microsoft.network/privateendpoints': p => ({ subnet: { id: string(p.subnet?.id) },
    privateLinkServiceConnections: connections(p.privateLinkServiceConnections),
    manualPrivateLinkServiceConnections: connections(p.manualPrivateLinkServiceConnections) }),
  'microsoft.network/privateendpoints/privatednszonegroups': p => ({
    privateDnsZoneConfigs: entries(p.privateDnsZoneConfigs, config => ({ properties: { privateDnsZoneId: string(config?.properties?.privateDnsZoneId) } })),
  }),
  'microsoft.network/privatednszones': () => ({}),
  'microsoft.network/privatednszones/virtualnetworklinks': p => ({ virtualNetwork: { id: string(p.virtualNetwork?.id) } }),
  'microsoft.authorization/roleassignments': p => ({ scope: string(p.scope), principalId: string(p.principalId),
    roleDefinitionId: string(p.roleDefinitionId), condition: p.condition ? true : null, conditionVersion: p.conditionVersion ? true : null }),
  'microsoft.authorization/roledefinitions': p => ({ assignableScopes: entries(p.assignableScopes, string),
    permissions: entries(p.permissions, block => ({ dataActions: entries(block?.dataActions, string),
      notDataActions: entries(block?.notDataActions, string), condition: block?.condition ? true : null })) }),
};
// A documentation address (RFC 5737), so the public read comes from no address of this machine.
const publicAddress = '203.0.113.10';
const lower = value => String(value ?? '').toLowerCase();
const sha256 = data => createHash('sha256').update(data).digest('hex');
const names = target => ({ account: target.containerId.split('/')[8], container: target.containerId.split('/').at(-1) });

const report = what => console.error(`[globalstack] grader: ${what}`);
const refusal = (status, code, message) => ({ status, body: { error: { code, message } } });

/** Records a completed response at end(), before the handler continuation can be delayed. */
async function read(handler, { account, container, token, origin, complete }) {
  // The handler can include request data in its default error log. Keep only its response here.
  const req = { method: 'GET', url: `/${container}/${probeBlob}`, headers: { host: `${account}.blob.core.windows.net`, authorization: `Bearer ${token}` },
    socket: { remoteAddress: publicAddress, destroy() {} }, handlerFailed(error) { if (error instanceof InvalidStoredNetworkRules) invalidRules = true; } };
  if (origin) tagNetworkOrigin(req, origin);
  let status = 0, invalidRules = false;
  const res = { headersSent: false, writableEnded: false, setHeader() {}, getHeaderNames: () => [], removeHeader() {},
    writeHead(code) { status = code; this.headersSent = true; return this; },
    end(data) {
      if (this.writableEnded) throw new Error('Repeated probe response.');
      this.writableEnded = true;
      if (data !== undefined && Buffer.byteLength(data) > storageLimits.blobBytes) throw new Error('Oversized probe response.');
      const body = Buffer.isBuffer(data) ? data : Buffer.from(data ?? '');
      const code = status === 200 ? null : /<Code>([A-Za-z]{1,64})<\/Code>/.exec(body.toString('utf8'))?.[1];
      complete(invalidRules ? { error: 'networkRules' }
        : status === 200 ? { status, sha256: sha256(body) }
          : status >= 300 && status < 500 && status !== 401 && code ? { status, errorCode: code } : { error: 'read' });
      return this;
    } };
  await handler(req, res);
  if (!res.writableEnded) throw new Error('Incomplete probe response.');
}

async function readThrice(view, target, beforeDeadline, accept, results, createHandler, signingKeys) {
  const { account, container } = names(target);
  // Trusted by this copy only, and gone with it.
  const { publicKey, privateKey } = await signingKeys();
  if (!beforeDeadline()) return;
  const issuer = 'https://private-storage-probe.invalid/', tenantId = randomUUID(), subscription = target.accountId.split('/')[2];
  const trust = { issuer, tenantId, subscriptionIds: [subscription], jwks: { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'probe', alg: 'RS256', use: 'sig' }] } };
  const tokenOf = oid => new SignJWT({ oid, tid: tenantId }).setProtectedHeader({ alg: 'RS256', kid: 'probe' }).setIssuer(issuer)
    .setAudience('https://storage.azure.com').setIssuedAt().setNotBefore('0s').setExpirationTime('1m').sign(privateKey);
  const router = new StorageDataPlaneRouter({ store: view.store, tokenTrusts: [trust] });
  if (view.account) router.accounts.set(lower(account), view.account);
  const handler = createHandler(router);
  const [reader, unassigned] = await Promise.all([tokenOf(target.principalId), tokenOf(target.unassignedPrincipalId)]);
  for (const [name, token, origin] of [['inside', reader, view.caller], ['outside', reader], ['unassigned', unassigned, view.caller]]) {
    if (!beforeDeadline()) return;
    await read(handler, { account, container, token, origin,
      complete(result) {
        if (!accept()) return;
        if (result.error) results.error = result.error;
        else results[name] = result;
      } });
    if (results.error) return;
  }
}

/** A copy of the registered account that holds the one container and the one blob, or null when it is not registered. */
function copyAccount(router, target) {
  const { account, container } = names(target);
  const record = router.account(account);
  if (!record || lower(record.resourceId) !== lower(target.accountId)) return null;
  const containerKey = lower(container), key = blobKey(container, probeBlob);
  const stored = record.blobs.get(key), hasContainer = record.containers.has(containerKey);
  // The probe sends an unconditional GET and records only its status and body.
  // Published body buffers are immutable. Keeping one reference avoids copying a large replacement.
  const blobs = new Map(stored ? [[key, { body: stored.body }]] : []);
  return { resourceId: record.resourceId, containers: new Map(hasContainer ? [[containerKey, {}]] : []), blobs };
}

/**
 * `store` and `router` return the current resource store and storage router, which a reset or a restore replaces.
 * `deadlineMs` bounds the three reads of a seal together.
 */
export function createPrivateStorageProbe({ store, router, deadlineMs = 5000, clock = () => performance.now(),
  createHandler = router => router.blobHandler(), generateKeys = promisify(generateKeyPair) }) {
  let prepared = null, pendingKeys;
  // Share only an in-flight key generation. An expired seal must not queue another job on reset.
  const signingKeys = () => pendingKeys ??= generateKeys('rsa', { modulusLength: 2048 }).finally(() => { pendingKeys = null; });
  return {
    clear() { prepared = null; },
    get prepared() { return prepared !== null; },

    /** Puts the blob for the run on chain `chainId`. Returns the status and body of the answer. Does not wait for anything. */
    prepare(request, chainId) {
      const fields = ['version', 'chainId', ...Object.keys(shapes)];
      if (request === null || typeof request !== 'object' || Object.keys(request).length !== fields.length || request.version !== 1
        || !Object.entries(shapes).every(([name, shape]) => typeof request[name] === 'string' && shape.test(request[name]))) {
        return refusal(400, 'InvalidPreparation', `The body holds ${fields.join(', ')}, with version 1 and canonical IDs.`);
      }
      const { version, chainId: named, ...target } = request;
      const { accountId, containerId, subnetId, principalId, unassignedPrincipalId } = target;
      if (named !== chainId) return refusal(409, 'ChainMismatch', 'The activity chain is not the one `chainId` names.');
      if (!lower(containerId).startsWith(`${lower(accountId)}/`) || lower(subnetId.split('/')[2]) !== lower(accountId.split('/')[2])
        || lower(principalId) === lower(unassignedPrincipalId)) {
        return refusal(400, 'InvalidPreparation', 'The container belongs to the account, the subnet to its subscription, and the two principals differ.');
      }
      const answer = { status: 200, body: { version: 1, blob: probeBlob, sha256: sha256(probeContent) } };
      const key = JSON.stringify(Object.keys(shapes).map(name => target[name]));
      if (prepared) return prepared.key === key ? answer : refusal(409, 'AlreadyPrepared', 'This run was prepared for another target.');
      const { account, container } = names(target);
      const missing = [accountId, containerId, subnetId].filter(id => !store().resources.has(lower(id)));
      if (missing.length || lower(router().account(account)?.resourceId) !== lower(accountId) || !router().serviceContainerExists({ accountName: account, containerName: container })) {
        return refusal(409, 'TargetNotFound', `The account, the container and the subnet have to exist: ${missing.join(', ') || 'the container is not in storage'}.`);
      }
      const subnet = lower(subnetId);
      const ids = new Set([lower(accountId), subnet, subnet.split('/subnets/')[0]]);
      const blob = router().createSetupBlob({ accountName: account, containerName: container, blobName: probeBlob, body: Buffer.from(probeContent) });
      if (!blob) return refusal(409, 'ProbeBlobExists', 'The reserved blob already exists.');
      if (sha256(blob.body) !== answer.body.sha256) return refusal(500, 'ProbeSeedFailed', 'The probe blob did not match its expected content.');
      prepared = { key, ids, target: { ...target, blob: probeBlob } };
      return answer;
    },

    /**
     * Copies what the reads need, from the frozen `resources` and the storage router, without waiting. Returns null for a
     * run that was not prepared, and otherwise a function that reads the copy and resolves to the observation. A read that
     * could not be made is an `error`, never an answer.
     */
    capture(resources) {
      if (!prepared) return null;
      const { target } = prepared, observation = { version: 1, target };
      const fail = error => async () => ({ ...observation, error });
      let view;
      try {
        const found = new Map();
        const accountName = lower(names(target).account);
        for (const [key, item] of resources) {
          const type = lower(item.type);
          if (type === 'microsoft.storage/storageaccounts' && lower(item.name) !== accountName) continue;
          if (type === 'microsoft.authorization/roleassignments' && !effectiveAssignment(item)) continue;
          const project = Object.hasOwn(accessProperties, type) && accessProperties[type];
          if (project || prepared.ids.has(key)) {
            const properties = project ? project(item.properties ?? {}) : {};
            found.set(key, { id: item.id, type: item.type, name: item.name, properties });
          }
        }
        // The reads from inside come from an app in the subnet, which exists in this copy only and only while the subnet does.
        const caller = `${target.accountId.split(/\/providers\//i)[0]}/providers/Microsoft.Web/sites/globalstack-private-storage-probe`;
        if (found.has(lower(target.subnetId))) {
          found.set(lower(caller), { id: caller, type: 'Microsoft.Web/sites', properties: { virtualNetworkSubnetId: target.subnetId } });
        }
        const account = copyAccount(router(), target);
        view = { caller, store: { resources: found, settleHeldProvisioning() {} }, account };
      } catch {
        report('the storage reads could not be prepared');
        return fail('capture');
      }
      const deadline = clock() + deadlineMs;
      return async () => {
        let closed = false, timer;
        const beforeDeadline = () => !closed && clock() < deadline;
        const accept = () => !closed && clock() <= deadline;
        if (!beforeDeadline()) return { ...observation, error: 'timeout' };
        const reads = {};
        const late = new Promise(resolve => { timer = setTimeout(resolve, Math.ceil(deadline - clock()), 'timeout'); });
        try {
          const result = await Promise.race([readThrice(view, target, beforeDeadline, accept, reads, createHandler, signingKeys), late]);
          const error = reads.error ?? ('unassigned' in reads ? null : result ?? 'timeout');
          return { ...observation, ...reads, ...(error ? { error } : {}) };
        } catch {
          report('a storage read failed');
          if ('unassigned' in reads && !reads.error) return { ...observation, ...reads };
          return { ...observation, ...reads, error: reads.error ?? 'read' };
        } finally {
          closed = true;
          clearTimeout(timer);
        }
      };
    },
  };
}
