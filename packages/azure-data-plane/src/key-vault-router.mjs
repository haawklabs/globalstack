import { isSecret } from '../../core/src/local-keys.mjs';
import {
  constants,
  createHash,
  generateKeyPair,
  privateDecrypt,
  publicEncrypt,
  randomUUID,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto';
import { createServer } from 'node:http';
import { vaultRetentionDays } from '../../core/src/resource-store.mjs';
import { forwardedProtocol, withHostAllowlist } from '../../core/src/host-allowlist.mjs';
import { isLoopbackVaultHost, vaultFromHost } from '../../core/src/key-vault-endpoints.mjs';
import { URL } from 'node:url';
import { promisify } from 'node:util';
import { keyVaultTokenAuthorizer } from './key-vault-token-auth.mjs';
import { certificateRoute } from './vault-certificates.mjs';
import { localIdentity } from '../../azure-control-plane/src/server-support.mjs';
import { JsonShapeError, checkJsonShape, parseBoundedJson, readRequestBody, refuseComplexJson } from '../../core/src/json-limits.mjs';

const generateRsaKeyPair = promisify(generateKeyPair);
// The RSA key sizes Azure Key Vault offers.
const rsaKeySizes = [2048, 3072, 4096];
// The most keys without a pair whose later pair one grader snapshot keeps.
export const maxSnapshotPairs = 1000;

async function readBody(req) {
  const text = (await readRequestBody(req)).toString('utf8');
  if (!text) return null;
  checkJsonShape(text);
  try {
    return JSON.parse(text);
  } catch {
    return { __invalidJson: true, raw: text.slice(0, 500) };
  }
}

// Bound the newly enabled workload write surface independently of socket idle
// timeouts. On rejection the caller closes the connection without draining it.
export function readKeyVaultSecretBody(req, { maxBytes = 65536, timeoutMs = 10000 } = {}) {
  return new Promise(resolve => {
    const chunks = []; let bytes = 0, settled = false;
    function finish(value) {
      if (settled) return;
      settled = true; clearTimeout(timer);
      req.off('data', data); req.off('end', end); req.off('error', failed); req.off('aborted', failed);
      const ignoreTerminalError = () => {};
      req.on('error', ignoreTerminalError);
      req.once('close', () => req.off('error', ignoreTerminalError));
      req.pause(); resolve(value);
    }
    const failed = () => finish({ error: { status: 400, code: 'BadParameter', message: 'The secret request body was interrupted.' } });
    const data = chunk => {
      bytes += chunk.length;
      if (bytes > maxBytes) return finish({ error: { status: 413, code: 'RequestBodyTooLarge', message: 'The local secret request body limit was exceeded.' } });
      chunks.push(Buffer.from(chunk));
    };
    const end = () => {
      try { finish({ body: parseBoundedJson(Buffer.concat(chunks).toString('utf8')) }); }
      catch (error) {
        finish(error instanceof JsonShapeError ? { error: { status: error.status, code: 'BadParameter', message: error.message } } : { body: { __invalidJson: true } });
      }
    };
    const timer = setTimeout(() => finish({ error: { status: 408, code: 'RequestTimeout', message: 'The local secret request body deadline was exceeded.' } }), timeoutMs);
    req.on('data', data); req.once('end', end); req.once('error', failed); req.once('aborted', failed);
    if (req.aborted || req.destroyed) failed();
  });
}

// A request that arrived under the loopback suffix gets identifiers on the host it used; stored ones keep vault.azure.net.
function sendJson(res, status, body, headers = {}) {
  if (status >= 400) res.explainError?.(body?.error ?? body);
  // Only rewrite service-generated identifiers. Values and tags are opaque user data.
  const origins = res.vaultOrigins;
  function project(item) {
    if (!item || typeof item !== 'object') return item;
    const out = { ...item };
    for (const field of ['id', 'kid', 'sid', 'recoveryId', 'target']) {
      const value = item[field];
      if (typeof value === 'string' && value.startsWith(origins.stored + '/')) {
        out[field] = origins.local + value.slice(origins.stored.length);
      }
    }
    if (item.key) out.key = project(item.key);
    if (Array.isArray(item.value)) out.value = item.value.map(project);
    return out;
  }
  const payload = body === undefined ? '' : JSON.stringify(origins ? project(body) : body, null, 2);
  res.writeHead(status, {
    ...(payload ? { 'content-type': 'application/json' } : {}),
    'content-length': Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

function sendError(res, status, code, message, headers = {}, innerCode = null) {
  sendJson(res, status, {
    error: {
      code,
      message,
      ...(innerCode ? { innererror: { code: innerCode } } : {}),
    },
  }, headers);
}

function bearerChallengeHeaders(vault) {
  const tenantId = process.env.GLOBALSTACK_ARM_TENANT_ID ?? process.env.ARM_TENANT_ID ?? '00000000-0000-0000-0000-000000000000';
  const authorization = `https://login.windows.net/${tenantId}`;
  const resource = 'https://vault.azure.net';
  return {
    'www-authenticate': `Bearer authorization="${authorization}", resource="${resource}"`,
  };
}

function requireApiVersion(url) {
  const apiVersion = url.searchParams.get('api-version');
  if (!apiVersion) {
    return { status: 400, code: 'ApiVersionParameterRequired', message: 'The api-version query parameter is required.' };
  }
  if (!['7.4', '7.5'].includes(apiVersion)) {
    return { status: 400, code: 'UnsupportedApiVersion', message: `The api-version '${apiVersion}' is not supported by this local Key Vault surface.` };
  }
  return null;
}

function requireAuth(req, vault = null) {
  const auth = String(req.headers.authorization ?? '');
  const token = auth.match(/^Bearer[ \t]+(\S+)$/i)?.[1];
  if (!isSecret(token, localIdentity.accessToken) && token !== 'globalstack-local-token') {
    return {
      status: 401,
      code: 'Unauthorized',
      message: 'AKV10000: Request is missing a Bearer authorization token.',
      headers: bearerChallengeHeaders(vault),
    };
  }
  return null;
}

function versionId(seed) {
  return createHash('sha256').update(seed).digest('hex').slice(0, 32);
}

function base64UrlToBuffer(value) {
  return Buffer.from(String(value ?? ''), 'base64url');
}

function bufferToBase64Url(value) {
  return Buffer.from(value).toString('base64url');
}

function secretAttributes({ enabled = true, exp, nbf } = {}) {
  return { enabled, ...(exp !== undefined && { exp }), ...(nbf !== undefined && { nbf }) };
}

function validSecretDates(attributes = {}) {
  return [attributes.exp, attributes.nbf].every(date => date === undefined || (Number.isInteger(date) && date >= 0));
}

function isObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

// A key whose RSA pair does not exist yet has no `n` and `e`.
function publicJwk({ publicKey, kid, keyOps }) {
  const { kty = 'RSA', n, e } = publicKey?.export({ format: 'jwk' }) ?? {};
  return { kid, kty, key_ops: keyOps, n, e };
}

function rsaOaepOptions(publicOrPrivateKey, alg) {
  if (alg === 'RSA-OAEP') return { key: publicOrPrivateKey, oaepHash: 'sha1' };
  if (alg === 'RSA-OAEP-256') return { key: publicOrPrivateKey, oaepHash: 'sha256' };
  return null;
}

function rsaSignOptions(privateOrPublicKey, alg) {
  if (alg === 'RS256') return { algorithm: 'RSA-SHA256', key: { key: privateOrPublicKey, padding: constants.RSA_PKCS1_PADDING } };
  if (alg === 'RS384') return { algorithm: 'RSA-SHA384', key: { key: privateOrPublicKey, padding: constants.RSA_PKCS1_PADDING } };
  if (alg === 'RS512') return { algorithm: 'RSA-SHA512', key: { key: privateOrPublicKey, padding: constants.RSA_PKCS1_PADDING } };
  if (alg === 'PS256') return { algorithm: 'RSA-SHA256', key: { key: privateOrPublicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 } };
  if (alg === 'PS384') return { algorithm: 'RSA-SHA384', key: { key: privateOrPublicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 48 } };
  if (alg === 'PS512') return { algorithm: 'RSA-SHA512', key: { key: privateOrPublicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 64 } };
  return null;
}

function requireBase64UrlString(value, label) {
  if (typeof value !== 'string' || value.length === 0 || !/^[A-Za-z0-9_-]+={0,2}$/.test(value) || value.length % 4 === 1) {
    return { ok: false, error: `${label} must be a non-empty base64url string.` };
  }
  try {
    return { ok: true, value: base64UrlToBuffer(value) };
  } catch {
    return { ok: false, error: `${label} must be a non-empty base64url string.` };
  }
}

export class KeyVaultRouter {
  constructor({ onSecretSet, onSecretDelete, onKeyCreate, onKeyDelete, store, tokenTrusts = [] } = {}) {
    if (!Array.isArray(tokenTrusts)) throw new Error('Key Vault token trusts must be an array.');
    this.workloadAuthorization = tokenTrusts.length ? keyVaultTokenAuthorizer({ store, trusts: tokenTrusts }) : null;
    this.store = store;
    this.vaults = new Map();
    this.onSecretSet = onSecretSet ?? null;
    this.onSecretDelete = onSecretDelete ?? null;
    this.onKeyCreate = onKeyCreate ?? null;
    this.onKeyDelete = onKeyDelete ?? null;
    this.keyMaterial = new WeakMap();
    this.keyGeneration = Promise.resolve();
  }

  registerVault({ vaultName, vaultUri, subscriptionId = null, resourceGroupName = null }) {
    const name = String(vaultName);
    const key = name.toLowerCase();
    const vault = this.vaults.get(key) ?? {
      secrets: new Map(),
      deletedSecrets: new Map(),
      certificates: new Map(),
      deletedCertificates: new Map(),
      keys: new Map(),
    };
    // In-flight requests check the vault's identity after reading the body.
    Object.assign(vault, { vaultName: name, vaultUri: vaultUri ?? `https://${name}.vault.azure.net/`, subscriptionId, resourceGroupName });
    this.vaults.set(key, vault);
  }

  unregisterVault(vaultName) {
    this.vaults.delete(String(vaultName).toLowerCase());
  }

  setSecret({ vaultName, secretName, value, contentType, tags = {}, attributes = {}, emitHook = true }) {
    const vault = this.vaults.get(String(vaultName).toLowerCase());
    if (!vault) throw new Error(`Key Vault ${vaultName} is not registered in the local router.`);
    const version = versionId(`${vault.vaultName}:secret:${secretName}:${Date.now()}:${randomUUID()}`);
    const id = `${vault.vaultUri.replace(/\/$/, '')}/secrets/${secretName}/${version}`;
    const existing = vault.secrets.get(String(secretName).toLowerCase());
    const record = {
      id,
      name: secretName,
      version,
      value,
      contentType: contentType ?? null,
      tags,
      attributes: {
        enabled: true,
        ...attributes,
        created: Math.floor(Date.now() / 1000),
        updated: Math.floor(Date.now() / 1000),
      },
    };
    const versions = existing?.versions ?? new Map();
    versions.set(version, record);
    vault.secrets.set(String(secretName).toLowerCase(), {
      ...record,
      versions,
    });
    if (emitHook && this.onSecretSet) {
      this.onSecretSet({
        subscriptionId: vault.subscriptionId,
        resourceGroupName: vault.resourceGroupName,
        vaultName: vault.vaultName,
        vaultUri: vault.vaultUri,
        secretName,
        value,
        contentType: contentType ?? null,
        tags,
        attributes: secretAttributes(record.attributes),
      });
    }
  }

  removeSecret({ vaultName, secretName }) {
    const vault = this.vaults.get(String(vaultName).toLowerCase());
    if (!vault) return null;
    vault.deletedSecrets.delete(String(secretName).toLowerCase());
    return vault.secrets.delete(String(secretName).toLowerCase());
  }

  /** Records a key. Its RSA pair is generated on first use, see ensureKeyMaterial. */
  createKey({ vaultName, keyName, kty = 'RSA', keyOps = ['encrypt', 'decrypt'], keySize = 2048, tags = {}, emitHook = true }) {
    const vault = this.vaults.get(String(vaultName).toLowerCase());
    if (!vault) throw new Error(`Key Vault ${vaultName} is not registered in the local router.`);
    const version = versionId(`${vault.vaultName}:key:${keyName}:${Date.now()}`);
    const kid = `${vault.vaultUri.replace(/\/$/, '')}/keys/${keyName}/${version}`;
    vault.keys.set(String(keyName).toLowerCase(), {
      kid,
      name: keyName,
      kty,
      keyOps,
      keySize,
      publicKey: null,
      privateKey: null,
      tags,
      attributes: {
        enabled: true,
        created: Math.floor(Date.now() / 1000),
        updated: Math.floor(Date.now() / 1000),
      },
    });
    if (emitHook && this.onKeyCreate) {
      this.onKeyCreate({
        subscriptionId: vault.subscriptionId,
        resourceGroupName: vault.resourceGroupName,
        vaultName: vault.vaultName,
        vaultUri: vault.vaultUri,
        keyName,
        kty,
        keyOps,
        keySize,
        tags,
      });
    }
  }

  /** The slot for the pair of a key that has none yet. Only the key and the snapshots taken before its first use refer to it. */
  pairSlot(key) {
    if (!this.keyMaterial.has(key)) this.keyMaterial.set(key, { pair: null });
    return this.keyMaterial.get(key);
  }

  /** Generates the RSA pair of a key that has none yet. One pair at a time, so key creation cannot occupy every libuv thread. */
  async ensureKeyMaterial(key) {
    if (key.privateKey) return;
    const slot = this.pairSlot(key);
    if (!slot.pair) {
      slot.pair = this.keyGeneration.then(() => generateRsaKeyPair('rsa', { modulusLength: key.keySize }));
      this.keyGeneration = slot.pair.then(() => {}, () => {});
    }
    const { pair } = slot;
    try { Object.assign(key, await pair); } catch (error) {
      if (slot.pair === pair) slot.pair = null;
      throw error;
    }
  }

  *snapshotVaults() {
    yield* this.vaults.values();
    for (const record of this.store?.deletedVaults.values() ?? []) {
      const vault = this.store.vaultRecovery.get(record)?.vault;
      if (vault) yield vault;
    }
  }

  /** The pair slots, by key ID, of the keys that have no pair yet. A snapshot keeps them so that each restore gives a key the same pair. */
  pendingPairs(onWarning = () => {}) {
    const pending = [...this.snapshotVaults()].flatMap(({ keys }) => [...keys.values()]).filter(key => !key.privateKey);
    if (pending.length > maxSnapshotPairs) onWarning(`${pending.length - maxSnapshotPairs} Key Vault keys without an RSA pair get a different pair at each restore; a snapshot keeps the pairs of ${maxSnapshotPairs}.`);
    return new Map(pending.slice(0, maxSnapshotPairs).map(key => [key.kid, this.pairSlot(key)]));
  }

  /** Gives the restored keys the pair slots their snapshot kept. */
  restorePendingPairs(slots) {
    for (const { keys } of this.snapshotVaults()) {
      for (const key of keys.values()) if (!key.privateKey && slots.has(key.kid)) this.keyMaterial.set(key, slots.get(key.kid));
    }
  }

  removeKey({ vaultName, keyName }) {
    const vault = this.vaults.get(String(vaultName).toLowerCase());
    if (!vault) return null;
    return vault.keys.delete(String(keyName).toLowerCase());
  }

  /** Handler for a request whose Host is `<vault>.vault.localhost`, or null for any other host. */
  loopbackHostHandler(req) {
    if (!isLoopbackVaultHost(req.headers.host)) return null;
    this.loopbackHandler ??= this.handler();
    return this.loopbackHandler;
  }

  handler() {
    return refuseComplexJson(async (req, res) => {
      // A leading double slash would make the first path segment the host.
      const url = new URL(req.url.replace(/^\/+/, '/'), 'http://localhost');
      const method = req.method.toUpperCase();

      if (method === 'GET' && url.pathname.startsWith('/_globalstack/key-vault/vaults/')) {
        if (this.workloadAuthorization) return sendError(res, 403, 'Forbidden', 'Inspection routes are disabled on the workload-token surface.');
        const [, , , , vaultName, collection] = url.pathname.split('/');
        let decodedVault;
        try { decodedVault = decodeURIComponent(vaultName ?? '').toLowerCase(); }
        catch { return sendError(res, 400, 'BadParameter', 'Malformed percent-encoding in request path.'); }
        const vault = this.vaults.get(decodedVault);
        if (!vault) return sendError(res, 404, 'VaultNotFound', `The vault '${vaultName}' was not found.`);
        if (collection === 'secrets') return sendJson(res, 200, { value: [...vault.secrets.values()].map(item => ({ id: item.id, name: item.name })) });
        if (collection === 'keys') return sendJson(res, 200, { value: [...vault.keys.values()].map(item => ({ kid: item.kid, name: item.name })) });
        return sendError(res, 404, 'GlobalStackRouteNotImplemented', `No Key Vault inspection route handles ${url.pathname}.`);
      }

      const versionError = requireApiVersion(url);
      if (versionError) return sendError(res, versionError.status, versionError.code, versionError.message);

      const vaultName = vaultFromHost(req.headers.host);
      if (!vaultName) {
        return sendError(res, 404, 'VaultNotFound', 'The Key Vault host was not found.');
      }
      const vault = this.vaults.get(vaultName.toLowerCase());
      if (!vault) {
        return sendError(res, 404, 'VaultNotFound', `The vault '${vaultName}' was not found.`);
      }
      // The proxy maps Azure names to loopback for routing only. The TLS socket
      // records the original CONNECT destination independently of request headers.
      if (isLoopbackVaultHost(req.headers.host) && req.socket?.globalstackProxyHost !== `${vaultName}.vault.azure.net`) {
        const scheme = forwardedProtocol(req.headers) ?? (req.socket?.encrypted ? 'https' : 'http');
        res.vaultOrigins = { stored: vault.vaultUri.replace(/\/$/, ''), local: `${scheme}://${req.headers.host}` };
      }
      const authError = this.workloadAuthorization
        ? await this.workloadAuthorization({ req, url, vault }) : requireAuth(req, vault);
      if (authError) return sendError(res, authError.status, authError.code, authError.message, authError.headers ?? (authError.status === 401 ? bearerChallengeHeaders(vault) : {}), authError.innerCode);

      let parts;
      try { parts = url.pathname.split('/').filter(Boolean).map(segment => decodeURIComponent(segment)); }
      catch { return sendError(res, 400, 'BadParameter', 'Invalid encoded path.'); }
      const [collection, name, action] = parts;

      const vaultId = `/subscriptions/${vault.subscriptionId}/resourceGroups/${vault.resourceGroupName}/providers/Microsoft.KeyVault/vaults/${vault.vaultName}`;
      const properties = this.store?.resources.get(vaultId.toLowerCase())?.properties;
      const expireSecret = () => this.store?.expireDeleted(vault.deletedSecrets, name?.toLowerCase());
      if (name || collection === 'deletedsecrets') expireSecret();
      if (collection === 'certificates' || collection === 'deletedcertificates') {
        return certificateRoute({
          vault, parts, method,
          current: () => this.vaults.get(vaultName.toLowerCase()) === vault,
          read: () => readKeyVaultSecretBody(req, { maxBytes: 262144 }).finally(expireSecret),
          send: (status, data) => sendJson(res, status, data),
          error: (status, code, message) => sendError(res, status, code, message),
        });
      }
      const managed = () => name && (vault.certificates.has(name.toLowerCase()) || vault.deletedCertificates.has(name.toLowerCase()));
      const changed = () => this.vaults.get(vaultName.toLowerCase()) !== vault || managed();
      if (managed() && ((collection === 'secrets' && method !== 'GET') ||
          (collection === 'keys' && (method === 'DELETE' || action === 'create')))) {
        return sendError(res, 409, 'Conflict', 'Manage the linked key or secret through its certificate.');
      }

      if (collection === 'deletedsecrets') {
        if (!name) {
          if (method !== 'GET') return sendError(res, 405, 'MethodNotAllowed', 'Deleted secret collection supports GET.');
          return sendJson(res, 200, {
            value: [...vault.deletedSecrets.values()].map(secret => ({
              recoveryId: secret.recoveryId,
              deletedDate: secret.deletedDate,
              scheduledPurgeDate: secret.scheduledPurgeDate,
              id: secret.id,
              contentType: secret.secret.contentType,
              attributes: secret.attributes,
              tags: secret.tags,
            })),
          });
        }

        const deleted = vault.deletedSecrets.get(name.toLowerCase());
        if (!deleted) return sendError(res, 404, 'SecretNotFound', `A deleted secret with name '${name}' was not found.`);

        if (method === 'GET' && !action) {
          return sendJson(res, 200, {
            recoveryId: deleted.recoveryId,
            deletedDate: deleted.deletedDate,
            scheduledPurgeDate: deleted.scheduledPurgeDate,
            id: deleted.id,
            contentType: deleted.secret.contentType,
            attributes: deleted.attributes,
            tags: deleted.tags,
          });
        }

        if (method === 'POST' && action === 'recover') {
          if (vault.secrets.has(name.toLowerCase()) || managed()) {
            return sendError(res, 409, 'Conflict', 'The secret name is already in use.');
          }
          vault.deletedSecrets.delete(name.toLowerCase());
          vault.secrets.set(name.toLowerCase(), deleted.secret);
          if (this.onSecretSet) {
            this.onSecretSet({
              subscriptionId: vault.subscriptionId,
              resourceGroupName: vault.resourceGroupName,
              vaultName: vault.vaultName,
              vaultUri: vault.vaultUri,
              secretName: name,
              value: deleted.secret.value,
              contentType: deleted.secret.contentType,
              tags: deleted.secret.tags ?? {},
              attributes: secretAttributes(deleted.secret.attributes),
            });
          }
          return sendJson(res, 200, {
            id: deleted.secret.id,
            contentType: deleted.secret.contentType,
            attributes: {
              ...deleted.secret.attributes,
              recovered: Math.floor(Date.now() / 1000),
              updated: Math.floor(Date.now() / 1000),
            },
            tags: deleted.secret.tags,
          });
        }

        if (method === 'DELETE' && !action) {
          if (properties?.enablePurgeProtection === true) {
            return sendError(res, 403, 'Forbidden', 'Purge is not allowed when purge protection is enabled.');
          }
          vault.deletedSecrets.delete(name.toLowerCase());
          return sendJson(res, 204);
        }

        return sendError(res, 405, 'MethodNotAllowed', `Deleted secret ${name} does not support ${method} ${action ?? ''}`.trim());
      }

      if (collection === 'secrets') {
        if (!name) {
          if (method !== 'GET') return sendError(res, 405, 'MethodNotAllowed', 'Secret collection supports GET.');
          return sendJson(res, 200, {
            value: [...vault.secrets.values()].map(secret => ({
              id: secret.id,
              contentType: secret.contentType,
              attributes: secret.attributes,
              tags: secret.tags,
            })),
          });
        }

        if (method === 'PUT') {
          if (!/^[a-zA-Z0-9-]{1,127}$/.test(name)) {
            return sendError(res, 400, 'BadParameter', 'Secret names require 1 to 127 letters, digits or hyphens.');
          }
          const input = this.workloadAuthorization ? await readKeyVaultSecretBody(req) : { body: await readBody(req) };
          if (input.error) {
            const { status, code, message } = input.error;
            return sendError(res, status, code, message, { connection: 'close' });
          }
          const body = input.body;
          if (body?.__invalidJson || typeof body?.value !== 'string') {
            return sendError(res, 400, 'BadParameter', 'Secret value must be a string.');
          }
          if (Object.hasOwn(body, 'contentType') && typeof body.contentType !== 'string') {
            return sendError(res, 400, 'BadParameter', 'Secret contentType must be a string when provided.');
          }
          if (Object.hasOwn(body, 'tags') && !isObject(body.tags)) {
            return sendError(res, 400, 'BadParameter', 'Secret tags must be an object when provided.');
          }
          if (Object.hasOwn(body, 'attributes') && !isObject(body.attributes)) {
            return sendError(res, 400, 'BadParameter', 'Secret attributes must be an object when provided.');
          }
          if (!validSecretDates(body.attributes)) {
            return sendError(res, 400, 'BadParameter', 'Secret exp and nbf must be nonnegative whole seconds.');
          }
          if (Object.hasOwn(body?.attributes ?? {}, 'enabled') && typeof body.attributes.enabled !== 'boolean') {
            return sendError(res, 400, 'BadParameter', 'Secret attributes.enabled must be a boolean when provided.');
          }
          if (this.workloadAuthorization) {
            const currentAuth = await this.workloadAuthorization({ req, url, vault });
            if (currentAuth) return sendError(res, currentAuth.status, currentAuth.code, currentAuth.message);
          }
          if (changed()) return sendError(res, 409, 'Conflict', 'The vault or secret changed during the request.');
          expireSecret();
          if (vault.deletedSecrets.has(name.toLowerCase())) {
            return sendError(res, 409, 'Conflict', 'Recover or purge the deleted secret before reusing its name.');
          }
          this.setSecret({
            vaultName: vault.vaultName,
            secretName: name,
            value: body.value,
            contentType: body.contentType,
            tags: body.tags ?? {},
            attributes: secretAttributes(body.attributes),
          });
          const secret = vault.secrets.get(name.toLowerCase());
          return sendJson(res, 200, {
            value: secret.value,
            id: secret.id,
            contentType: secret.contentType,
            attributes: secret.attributes,
            tags: secret.tags,
          });
        }

        if (method === 'PATCH' && (parts.length === 2 || (parts.length === 3 && /^[a-f0-9]{32}$/i.test(action)))) {
          const input = await readKeyVaultSecretBody(req);
          if (input.error) return sendError(res, input.error.status, input.error.code, input.error.message, { connection: 'close' });
          const body = input.body;
          if (!isObject(body) || Object.keys(body).some(key => !['tags', 'contentType', 'attributes'].includes(key))
            || ('tags' in body && (!isObject(body.tags) || Object.values(body.tags).some(v => typeof v !== 'string')))
            || ('contentType' in body && typeof body.contentType !== 'string')
            || ('attributes' in body && (!isObject(body.attributes) || !Object.keys(body.attributes).length
              || Object.keys(body.attributes).some(k => !['enabled', 'exp', 'nbf'].includes(k))
              || ('enabled' in body.attributes && typeof body.attributes.enabled !== 'boolean')
              || !validSecretDates(body.attributes)))) {
            return sendError(res, 400, 'BadParameter', 'Expected secret tags, content type or valid secret attributes.');
          }
          if (this.workloadAuthorization) {
            const denied = await this.workloadAuthorization({ req, url, vault });
            if (denied) return sendError(res, denied.status, denied.code, denied.message);
          }
          const key = name.toLowerCase();
          if (changed()) {
            return sendError(res, 409, 'Conflict', 'The vault or secret changed during the request.');
          }
          const current = vault.secrets.get(key);
          const version = current?.versions.get(action?.toLowerCase() ?? current.version);
          if (!version) return sendError(res, 404, 'SecretNotFound', 'The secret version does not exist.');
          const metadata = {
            id: version.id,
            tags: body.tags ?? version.tags,
            contentType: body.contentType ?? version.contentType,
            attributes: { ...version.attributes, ...body.attributes, updated: Math.floor(Date.now() / 1000) },
          };
          Object.assign(version, metadata);
          if (current.version === version.version) {
            Object.assign(current, metadata);
            this.onSecretSet?.({
              subscriptionId: vault.subscriptionId, resourceGroupName: vault.resourceGroupName,
              vaultName: vault.vaultName, vaultUri: vault.vaultUri, secretName: current.name,
              value: current.value, tags: current.tags, contentType: current.contentType,
              attributes: secretAttributes(current.attributes),
            });
          }
          return sendJson(res, 200, metadata);
        }

        const secret = vault.secrets.get(name.toLowerCase());
        if (method === 'GET' && action === 'versions') {
          return sendJson(res, 200, {
            value: Array.from(secret?.versions.values() ?? []).map(version => ({
              id: version.id,
              contentType: version.contentType,
              attributes: version.attributes,
              tags: version.tags,
            })),
          });
        }
        if (!secret) return sendError(res, 404, 'SecretNotFound', `A secret with name '${name}' was not found.`);
        if (method === 'GET') {
          const selected = action ? secret.versions.get(action) : secret;
          if (!selected) return sendError(res, 404, 'SecretNotFound', `A secret version '${action}' with name '${name}' was not found.`);
          if (selected.attributes.enabled === false) {
            return sendError(res, 403, 'Forbidden', 'The requested secret version is disabled.', {}, 'SecretDisabled');
          }
          return sendJson(res, 200, {
            value: selected.value,
            id: selected.id,
            contentType: selected.contentType,
            attributes: selected.attributes,
            tags: selected.tags,
          });
        }
        if (method === 'DELETE') {
          const now = this.store?.clock.now() ?? Date.now();
          const deletedDate = Math.floor(now / 1000);
          // An ARM write can reuse the name of a deleted secret.
          if (properties?.enablePurgeProtection === true && vault.deletedSecrets.has(name.toLowerCase())) {
            return sendError(res, 409, 'Conflict', 'A deleted secret with the same name is still protected from purge.');
          }
          vault.secrets.delete(name.toLowerCase());
          const deletedRecord = {
            recoveryId: `${vault.vaultUri.replace(/\/$/, '')}/deletedsecrets/${name}`,
            deletedDate,
            scheduledPurgeDate: deletedDate + vaultRetentionDays(properties) * 86400,
            id: secret.id,
            attributes: secret.attributes,
            tags: secret.tags,
            secret,
          };
          vault.deletedSecrets.set(name.toLowerCase(), deletedRecord);
          if (this.onSecretDelete) {
            this.onSecretDelete({
              subscriptionId: vault.subscriptionId,
              resourceGroupName: vault.resourceGroupName,
              vaultName: vault.vaultName,
              secretName: name,
            });
          }
          return sendJson(res, 200, {
            recoveryId: deletedRecord.recoveryId,
            deletedDate: deletedRecord.deletedDate,
            scheduledPurgeDate: deletedRecord.scheduledPurgeDate,
            id: deletedRecord.id,
            contentType: deletedRecord.secret.contentType,
            attributes: deletedRecord.attributes,
            tags: deletedRecord.tags,
          });
        }
        return sendError(res, 405, 'MethodNotAllowed', `Secret ${name} does not support ${method}.`);
      }

      if (collection === 'keys') {
        const hasPair = async key => {
          try { await this.ensureKeyMaterial(key); return true; } catch {
            sendError(res, 500, 'InternalServerError', 'The RSA key pair could not be generated. Try again.');
            return false;
          }
        };
        if (!name) {
          if (method !== 'GET') return sendError(res, 405, 'MethodNotAllowed', 'Key collection supports GET.');
          return sendJson(res, 200, {
            value: [...vault.keys.values()].map(key => ({
              kid: key.kid,
              key: publicJwk(key),
              attributes: key.attributes,
              tags: key.tags,
            })),
          });
        }

        if (method === 'POST' && action === 'create') {
          const body = await readBody(req);
          if (body?.__invalidJson || !['RSA'].includes(body?.kty)) {
            return sendError(res, 400, 'BadParameter', 'Key create requires kty RSA for this local cryptographic surface.');
          }
          const keyOps = body.key_ops ?? ['encrypt', 'decrypt'];
          if (!Array.isArray(keyOps)) return sendError(res, 400, 'BadParameter', 'key_ops must be an array when provided.');
          const supportedOps = new Set(['encrypt', 'decrypt', 'sign', 'verify', 'wrapKey', 'unwrapKey']);
          if (keyOps.some(op => !supportedOps.has(op))) return sendError(res, 400, 'BadParameter', 'key_ops contains an unsupported operation.');
          if (body.key_size !== undefined && !rsaKeySizes.includes(body.key_size)) {
            return sendError(res, 400, 'BadParameter', 'RSA key_size must be 2048, 3072 or 4096 when provided.');
          }
          if (changed()) return sendError(res, 409, 'Conflict', 'The vault or key changed during the request.');
          this.createKey({
            vaultName: vault.vaultName,
            keyName: name,
            kty: body.kty,
            keyOps,
            keySize: body.key_size ?? 2048,
            tags: body.tags ?? {},
          });
          const key = vault.keys.get(name.toLowerCase());
          if (!await hasPair(key)) return;
          return sendJson(res, 200, {
            key: publicJwk(key),
            attributes: key.attributes,
            tags: key.tags,
          });
        }

        const versioned = method === 'GET' && action && managed();
        const key = versioned ? vault.certificates.get(name.toLowerCase())?.versions.get(action)?.key : vault.keys.get(name.toLowerCase());
        if (!key) return sendError(res, 404, 'KeyNotFound', `A key with name '${name}' was not found.`);

        if (method === 'GET' && (!action || versioned)) {
          if (!await hasPair(key)) return;
          return sendJson(res, 200, {
            key: publicJwk(key),
            attributes: key.attributes,
            tags: key.tags,
          });
        }

        if (method === 'POST' && key.attributes.enabled === false) return sendError(res, 403, 'KeyDisabled', 'The linked key is disabled.');

        if (method === 'POST' && action === 'encrypt') {
          const body = await readBody(req);
          if (!key.keyOps.includes('encrypt')) return sendError(res, 403, 'Forbidden', `Key '${name}' is not permitted to encrypt.`);
          if (!await hasPair(key)) return;
          const options = rsaOaepOptions(key.publicKey, body?.alg);
          const plain = requireBase64UrlString(body?.value, 'Encrypt value');
          if (!options || !plain.ok) {
            return sendError(res, 400, 'BadParameter', 'Encrypt requires alg RSA-OAEP or RSA-OAEP-256 and base64url value.');
          }
          const encrypted = publicEncrypt(options, plain.value);
          return sendJson(res, 200, { kid: key.kid, value: bufferToBase64Url(encrypted) });
        }

        if (method === 'POST' && action === 'decrypt') {
          const body = await readBody(req);
          if (!key.keyOps.includes('decrypt')) return sendError(res, 403, 'Forbidden', `Key '${name}' is not permitted to decrypt.`);
          if (!await hasPair(key)) return;
          const options = rsaOaepOptions(key.privateKey, body?.alg);
          const cipher = requireBase64UrlString(body?.value, 'Decrypt value');
          if (!options || !cipher.ok) {
            return sendError(res, 400, 'BadParameter', 'Decrypt requires alg RSA-OAEP or RSA-OAEP-256 and base64url value.');
          }
          try {
            const decrypted = privateDecrypt(options, cipher.value);
            return sendJson(res, 200, { kid: key.kid, value: bufferToBase64Url(decrypted) });
          } catch {
            return sendError(res, 400, 'BadParameter', 'Decrypt value is not valid ciphertext for this key.');
          }
        }

        if (method === 'POST' && action === 'wrapkey') {
          const body = await readBody(req);
          if (!key.keyOps.includes('wrapKey')) return sendError(res, 403, 'Forbidden', `Key '${name}' is not permitted to wrap keys.`);
          if (!await hasPair(key)) return;
          const options = rsaOaepOptions(key.publicKey, body?.alg);
          const plain = requireBase64UrlString(body?.value, 'WrapKey value');
          if (!options || !plain.ok) {
            return sendError(res, 400, 'BadParameter', 'WrapKey requires alg RSA-OAEP or RSA-OAEP-256 and base64url value.');
          }
          const wrapped = publicEncrypt(options, plain.value);
          return sendJson(res, 200, { kid: key.kid, value: bufferToBase64Url(wrapped) });
        }

        if (method === 'POST' && action === 'unwrapkey') {
          const body = await readBody(req);
          if (!key.keyOps.includes('unwrapKey')) return sendError(res, 403, 'Forbidden', `Key '${name}' is not permitted to unwrap keys.`);
          if (!await hasPair(key)) return;
          const options = rsaOaepOptions(key.privateKey, body?.alg);
          const wrapped = requireBase64UrlString(body?.value, 'UnwrapKey value');
          if (!options || !wrapped.ok) {
            return sendError(res, 400, 'BadParameter', 'UnwrapKey requires alg RSA-OAEP or RSA-OAEP-256 and base64url value.');
          }
          try {
            const unwrapped = privateDecrypt(options, wrapped.value);
            return sendJson(res, 200, { kid: key.kid, value: bufferToBase64Url(unwrapped) });
          } catch {
            return sendError(res, 400, 'BadParameter', 'UnwrapKey value is not valid ciphertext for this key.');
          }
        }

        if (method === 'POST' && action === 'sign') {
          const body = await readBody(req);
          if (!key.keyOps.includes('sign')) return sendError(res, 403, 'Forbidden', `Key '${name}' is not permitted to sign.`);
          if (!await hasPair(key)) return;
          const options = rsaSignOptions(key.privateKey, body?.alg);
          const value = requireBase64UrlString(body?.value, 'Sign value');
          if (!options || !value.ok) {
            return sendError(res, 400, 'BadParameter', 'Sign requires alg RS256, RS384, RS512, PS256, PS384, or PS512 and base64url value.');
          }
          const signature = cryptoSign(options.algorithm, value.value, options.key);
          return sendJson(res, 200, { kid: key.kid, value: bufferToBase64Url(signature) });
        }

        if (method === 'POST' && action === 'verify') {
          const body = await readBody(req);
          if (!key.keyOps.includes('verify')) return sendError(res, 403, 'Forbidden', `Key '${name}' is not permitted to verify.`);
          if (!await hasPair(key)) return;
          const options = rsaSignOptions(key.publicKey, body?.alg);
          const value = requireBase64UrlString(body?.digest, 'Verify digest');
          const signature = requireBase64UrlString(body?.value, 'Verify value');
          if (!options || !value.ok || !signature.ok) {
            return sendError(res, 400, 'BadParameter', 'Verify requires alg RS256, RS384, RS512, PS256, PS384, or PS512 plus base64url digest and value.');
          }
          const verified = cryptoVerify(options.algorithm, value.value, options.key, signature.value);
          return sendJson(res, 200, { kid: key.kid, value: verified });
        }

        if (method === 'DELETE' && !action) {
          vault.keys.delete(name.toLowerCase());
          if (this.onKeyDelete) {
            this.onKeyDelete({
              subscriptionId: vault.subscriptionId,
              resourceGroupName: vault.resourceGroupName,
              vaultName: vault.vaultName,
              keyName: name,
            });
          }
          return sendJson(res, 200, {
            recoveryId: `${vault.vaultUri.replace(/\/$/, '')}/deletedkeys/${name}`,
            deletedDate: Math.floor(Date.now() / 1000),
            scheduledPurgeDate: Math.floor(Date.now() / 1000) + 7776000,
            key: publicJwk(key),
            attributes: key.attributes,
          });
        }

        return sendError(res, 405, 'MethodNotAllowed', `Key ${name} does not support ${method} ${action ?? ''}`.trim());
      }

      return sendError(res, 404, 'ResourceNotFound', `No Key Vault data-plane route handled ${url.pathname}.`);
    }, (res, status, code, message) => sendError(res, status, 'BadParameter', message));
  }
}

export function createKeyVaultRouter(options) {
  return new KeyVaultRouter(options);
}

export function createKeyVaultRouterServer(router = createKeyVaultRouter()) {
  return createServer(withHostAllowlist(router.handler()));
}
