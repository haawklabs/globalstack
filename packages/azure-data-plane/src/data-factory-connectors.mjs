import { isSecret } from '../../core/src/local-keys.mjs';
import { globMatches } from '../../core/src/wildcard-match.mjs';
import { outboundFetch } from './outbound-policy.mjs';
import { blobDataRoles } from './storage-token-auth.mjs';
import { keyVaultSecretsOfficerRole, keyVaultSecretsUserRole } from './key-vault-token-auth.mjs';
import { CopyError } from './data-factory-formats.mjs';
import { readResponse, RunLimitError, runLimits, unmetered } from './data-factory-meter.mjs';
import { evaluateValue } from './data-factory-expressions.mjs';
import { withoutSurrounding } from '../../core/src/trim-run.mjs';

const lower = value => String(value ?? '').toLowerCase();
const keyVaultAdministratorRole = '00482a5a-887f-4fb3-b363-3b7fe8e74483';

function parseConnectionString(text) {
  const entries = {};
  for (const part of String(text ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    entries[part.slice(0, index).trim().toLowerCase()] = part.slice(index + 1).trim();
  }
  return entries;
}

function hasRole(store, { principalId, target, subscriptionId, roles }) {
  for (const assignment of store?.resources.values() ?? []) {
    if (lower(assignment.type) !== 'microsoft.authorization/roleassignments') continue;
    const properties = assignment.properties ?? {}, scope = lower(properties.scope);
    const role = /^\/subscriptions\/([^/]+)\/providers\/Microsoft.Authorization\/roleDefinitions\/([^/]+)$/i.exec(properties.roleDefinitionId ?? '');
    if (!scope || !(target === scope || target.startsWith(`${scope}/`)) || lower(properties.principalId) !== lower(principalId)
      || properties.condition || lower(role?.[1]) !== lower(subscriptionId)) continue;
    if (roles.includes(lower(role?.[2]))) return true;
  }
  return false;
}

function resourceByName(store, type, name) {
  return [...(store?.resources.values() ?? [])].find(resource => lower(resource.type) === lower(type) && lower(resource.name) === lower(name)) ?? null;
}

// A wildcard path: `*` is any run of characters within one path part and `?` is one such character.
function glob(pattern) {
  if (!pattern) return null;
  const parts = String(pattern).split('/');
  return { test(path) {
    const names = path.split('/');
    return names.length === parts.length && parts.every((part, index) => globMatches(part, names[index]));
  } };
}

export function joinPath(...parts) {
  return parts.map(part => withoutSurrounding(String(part ?? ''), '/')).filter(Boolean).join('/');
}

// Resolves linked services, secrets and data stores for one factory.
export class DataFactoryServices {
  constructor({ store, storageRouter = null, keyVaultRouter = null, sqlClientFactory = null, fetch = outboundFetch, tokenProvider = null,
    factory, lookup }) {
    this.store = store;
    this.storageRouter = storageRouter;
    this.keyVaultRouter = keyVaultRouter;
    this.sqlClientFactory = sqlClientFactory;
    this.fetch = fetch;
    this.tokenProvider = tokenProvider;
    this.factory = factory;
    this.lookup = lookup;
  }

  get identity() {
    const identity = this.factory?.identity;
    const types = String(identity?.type ?? '').split(',').map(value => value.trim().toLowerCase());
    if (!types.includes('systemassigned') || !identity.principalId) return null;
    return { principalId: identity.principalId, tenantId: identity.tenantId };
  }

  linkedService(reference, context) {
    const name = reference?.referenceName;
    const resource = this.lookup('linkedservices', name);
    if (!resource) throw new CopyError(`The linked service '${name}' referenced by the activity was not found.`, { errorCode: '2103' });
    const definition = resource.properties ?? {};
    const defaults = Object.fromEntries(Object.entries(definition.parameters ?? {}).map(([key, value]) => [key, value?.defaultValue ?? null]));
    const supplied = evaluateValue(reference.parameters ?? {}, context);
    const scope = { ...context, linkedService: { ...defaults, ...supplied } };
    return { name, type: definition.type, typeProperties: evaluateValue(definition.typeProperties ?? {}, scope), scope };
  }

  async secret(value, context) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'string') return value;
    if (value.type === 'SecureString') return String(value.value ?? '');
    if (value.type !== 'AzureKeyVaultSecret') return String(value);
    const vault = this.linkedService(value.store, context);
    if (vault.type !== 'AzureKeyVault') throw new CopyError(`The linked service '${vault.name}' is not an Azure Key Vault linked service.`, { errorCode: '2103' });
    const baseUrl = String(vault.typeProperties.baseUrl ?? '');
    const secretName = String(evaluateValue(value.secretName, context) ?? '');
    const secretVersion = value.secretVersion ? String(evaluateValue(value.secretVersion, context)) : '';
    const fail = reason => new CopyError(`Failed to get the secret from key vault, secretName: ${secretName}, secretVersion: ${secretVersion}, vaultBaseUrl: ${baseUrl}. The error message is: ${reason}`, { errorCode: '2011' });
    const vaultName = /^https:\/\/([a-z0-9-]+)\.vault\.azure\.net\/?$/i.exec(baseUrl)?.[1];
    if (!vaultName) throw fail('The vault base URL is not a local Key Vault URL.');
    const identity = this.identity;
    if (!identity) throw fail('The data factory has no system-assigned managed identity.');
    const resource = resourceByName(this.store, 'Microsoft.KeyVault/vaults', vaultName);
    const localVault = this.keyVaultRouter?.vaults.get(lower(vaultName));
    if (!resource || !localVault) throw fail('Operation returned an invalid status code \'NotFound\'');
    const properties = resource.properties ?? {};
    const subscriptionId = /^\/subscriptions\/([^/]+)\//i.exec(resource.id)?.[1];
    const allowed = properties.enableRbacAuthorization === true
      ? hasRole(this.store, { principalId: identity.principalId, target: lower(`${resource.id}/secrets/${secretName}`), subscriptionId,
        roles: [keyVaultSecretsUserRole, keyVaultSecretsOfficerRole, keyVaultAdministratorRole] })
      : (properties.accessPolicies ?? []).some(policy => lower(policy?.objectId) === lower(identity.principalId)
        && (policy.permissions?.secrets ?? []).some(permission => ['get', 'all'].includes(lower(permission))));
    if (!allowed) throw fail('Operation returned an invalid status code \'Forbidden\'');
    const record = localVault.secrets.get(lower(secretName));
    const selected = secretVersion ? record?.versions?.get(secretVersion) : record;
    if (!selected || selected.attributes?.enabled === false) throw fail('Operation returned an invalid status code \'NotFound\'');
    return String(selected.value ?? '');
  }

  // Blob and ADLS Gen2 stores share the local Blob router; a Gen2 file system is a container.
  async blobStore(linked, context) {
    const typeProperties = linked.typeProperties;
    let accountName = null, accountKey = null;
    if (typeProperties.sasUri || typeProperties.sasToken || typeProperties.servicePrincipalId || typeProperties.credential) {
      throw new CopyError(`ErrorCode=UserErrorNotSupportedAuthentication,Message=The authentication configured on linked service '${linked.name}' is not supported by the local Data Factory runtime; use an account key or the factory's system-assigned managed identity.`);
    }
    if (typeProperties.connectionString) {
      const connection = parseConnectionString(await this.secret(typeProperties.connectionString, context));
      accountName = connection.accountname ?? null;
      accountKey = connection.accountkey ?? (typeProperties.accountKey ? await this.secret(typeProperties.accountKey, context) : null);
      if (!accountKey) throw new CopyError(`ErrorCode=UserErrorNotSupportedAuthentication,Message=The connection string of linked service '${linked.name}' has no account key.`);
    } else {
      const endpoint = String(typeProperties.serviceEndpoint ?? typeProperties.url ?? '');
      accountName = /^https:\/\/([a-z0-9]{3,24})\.(blob|dfs)\.core\.windows\.net\/?$/i.exec(endpoint)?.[1] ?? null;
      if (typeProperties.accountKey) accountKey = await this.secret(typeProperties.accountKey, context);
      if (!accountName) throw new CopyError(`ErrorCode=UserErrorInvalidEndpoint,Message=The endpoint '${endpoint}' of linked service '${linked.name}' is not a storage endpoint.`);
    }
    const account = this.storageRouter?.account(accountName);
    const resource = resourceByName(this.store, 'Microsoft.Storage/storageAccounts', accountName);
    if (!account || !resource) {
      throw new CopyError(`ErrorCode=AzureBlobOperationFailed,Message=Blob operation Failed. The remote name could not be resolved: '${accountName}.blob.core.windows.net'.`);
    }
    const auth = accountKey ? { kind: 'key', accountKey } : { kind: 'identity', identity: this.identity };
    if (auth.kind === 'identity' && !auth.identity) {
      throw new CopyError(`ErrorCode=UserErrorNotSupportedAuthentication,Message=Linked service '${linked.name}' uses managed identity authentication but the data factory has no system-assigned managed identity.`);
    }
    return new BlobStore({ store: this.store, router: this.storageRouter, account, resource, auth });
  }

  async fileStore(linked, context) {
    if (linked.type === 'AzureBlobStorage' || linked.type === 'AzureBlobFS') return this.blobStore(linked, context);
    if (linked.type === 'HttpServer') {
      const typeProperties = linked.typeProperties;
      const authenticationType = typeProperties.authenticationType ?? 'Anonymous';
      if (!['Anonymous', 'Basic'].includes(authenticationType)) {
        throw new CopyError(`ErrorCode=UserErrorNotSupportedAuthentication,Message=HTTP authentication type '${authenticationType}' is not supported by the local Data Factory runtime.`);
      }
      const headers = {};
      if (authenticationType === 'Basic') {
        const password = await this.secret(typeProperties.password, context);
        headers.authorization = `Basic ${Buffer.from(`${typeProperties.userName ?? ''}:${password ?? ''}`).toString('base64')}`;
      }
      return new HttpStore({ fetch: this.fetch, baseUrl: String(typeProperties.url ?? ''), headers, resourceId: this.factory?.id ?? null });
    }
    throw new CopyError(`ErrorCode=UserErrorNotSupportedConnector,Message=Linked service type '${linked.type}' is not a file store supported by the local Data Factory runtime.`);
  }

  async relational(linked, context) {
    const typeProperties = linked.typeProperties;
    const connection = typeProperties.connectionString ? parseConnectionString(await this.secret(typeProperties.connectionString, context)) : {};
    let server, port, database, userName, password, authenticationType;
    if (linked.type === 'AzureSqlDatabase') {
      const source = connection.server ?? connection['data source'] ?? connection.address ?? typeProperties.server ?? '';
      const hostPort = String(source).replace(/^tcp:/i, '');
      [server, port] = hostPort.split(',');
      database = connection['initial catalog'] ?? connection.database ?? typeProperties.database;
      userName = connection['user id'] ?? connection.uid ?? connection.user ?? typeProperties.userName;
      password = connection.password ?? connection.pwd ?? (typeProperties.password ? await this.secret(typeProperties.password, context) : null);
      authenticationType = typeProperties.authenticationType ?? (userName ? 'SQL' : 'SystemAssignedManagedIdentity');
    } else {
      server = connection.host ?? connection.server ?? typeProperties.server;
      port = connection.port ?? typeProperties.port;
      database = connection.database ?? typeProperties.database;
      userName = connection.uid ?? connection.username ?? connection['user id'] ?? typeProperties.username;
      password = connection.password ?? connection.pwd ?? (typeProperties.password ? await this.secret(typeProperties.password, context) : null);
      authenticationType = typeProperties.authenticationType ?? (userName ? 'Basic' : 'SystemAssignedManagedIdentity');
    }
    const fail = reason => new CopyError(`ErrorCode=SqlFailedToConnect,Message=Cannot connect to ${linked.type === 'AzureSqlDatabase' ? 'SQL Database' : 'Azure Database for PostgreSQL'}. Server: '${server ?? ''}', Database: '${database ?? ''}', User: '${userName ?? ''}'. ${reason}`);
    const suffix = linked.type === 'AzureSqlDatabase' ? '.database.windows.net' : '.postgres.database.azure.com';
    const serverType = linked.type === 'AzureSqlDatabase' ? 'Microsoft.Sql/servers' : 'Microsoft.DBforPostgreSQL/flexibleServers';
    const serverName = lower(server).endsWith(suffix) ? lower(server).slice(0, -suffix.length) : null;
    if (!serverName || !resourceByName(this.store, serverType, serverName)) throw fail('The server was not found in the local resource store.');
    let authentication;
    if (['SystemAssignedManagedIdentity', 'ManagedIdentity'].includes(authenticationType)) {
      const identity = this.identity;
      if (!identity) throw fail('The data factory has no system-assigned managed identity.');
      const resource = linked.type === 'AzureSqlDatabase' ? 'https://database.windows.net/' : 'https://ossrdbms-aad.database.windows.net';
      const token = this.tokenProvider ? await this.tokenProvider({ ...identity, resource }) : null;
      authentication = { type: 'ManagedIdentity', principalId: identity.principalId, tenantId: identity.tenantId, token };
    } else if (['SQL', 'Basic'].includes(authenticationType)) {
      authentication = { type: 'Password', userName, password };
    } else throw fail(`Authentication type '${authenticationType}' is not supported by the local Data Factory runtime.`);
    if (!this.sqlClientFactory) throw fail('No local relational client is configured for the Data Factory runtime.');
    try {
      return await this.sqlClientFactory({ type: linked.type, server: lower(server), serverName, port: port ? Number(port) : null, database, authentication });
    } catch (error) {
      throw fail(error.message);
    }
  }

  async token(resource) {
    const identity = this.identity;
    if (!identity) throw new CopyError('The data factory has no system-assigned managed identity.', { errorCode: '2108' });
    if (!this.tokenProvider) throw new CopyError('Managed identity tokens are not available in the local Data Factory runtime; configure a token provider.', { errorCode: '2108' });
    return this.tokenProvider({ ...identity, resource });
  }
}

class BlobStore {
  constructor({ store, router, account, resource, auth }) {
    this.store = store;
    this.router = router;
    this.account = account;
    this.resource = resource;
    this.auth = auth;
  }

  authorize(container, path, write) {
    const deny = reason => new CopyError(`ErrorCode=AzureBlobOperationFailed,Message=Blob operation Failed. ContainerName: ${container}, path: ${path}. ${reason}`);
    const properties = this.resource.properties ?? {};
    if (lower(properties.publicNetworkAccess) === 'disabled') throw deny('This request is not authorized to perform this operation.');
    if (this.auth.kind === 'key') {
      if (this.account.allowSharedKeyAccess === false) throw deny('Key based authentication is not permitted on this storage account.');
      if (!isSecret(this.auth.accountKey, this.account.accountKey)) throw deny('Server failed to authenticate the request. Make sure the value of Authorization header is formed correctly including the signature.');
    } else {
      const subscriptionId = /^\/subscriptions\/([^/]+)\//i.exec(this.resource.id)?.[1];
      const roles = write ? [blobDataRoles.contributor, blobDataRoles.owner] : [blobDataRoles.reader, blobDataRoles.contributor, blobDataRoles.owner];
      if (!hasRole(this.store, { principalId: this.auth.identity.principalId, subscriptionId, roles,
        target: lower(`${this.resource.id}/blobServices/default/containers/${container}`) })) {
        throw deny('This request is not authorized to perform this operation using this permission.');
      }
    }
    if (lower(properties.networkAcls?.defaultAction) === 'deny'
      && !(this.auth.kind === 'identity' && String(properties.networkAcls?.bypass ?? '').split(',').map(value => value.trim()).includes('AzureServices'))) {
      throw deny('This request is not authorized to perform this operation.');
    }
  }

  location(location) {
    const container = location.container ?? location.fileSystem;
    if (!container) throw new CopyError('ErrorCode=UserErrorInvalidLocation,Message=The dataset location needs a container or file system.');
    return { container: String(container), folder: joinPath(location.folderPath), fileName: location.fileName ? String(location.fileName) : '' };
  }

  // Returns [{ name (path in container), relative, size }].
  list({ container, folder, fileName }, { recursive = true, wildcardFolderPath = null, wildcardFileName = null, meter = unmetered } = {}) {
    this.authorize(container, joinPath(folder, fileName), false);
    const root = wildcardFolderPath ? '' : folder;
    const listed = this.router.serviceListBlobs({ accountName: this.account.accountName, containerName: container, prefix: root ? `${root}/` : '' });
    if (!listed) throw new CopyError(`ErrorCode=UserErrorSourceBlobNotExists,Message=The required Blob is missing. ContainerName: ${container}, path: ${joinPath(folder, fileName)}.`);
    if (fileName && !wildcardFileName) {
      const path = joinPath(folder, fileName);
      const blob = listed.find(item => item.name === path);
      if (!blob) throw new CopyError(`ErrorCode=UserErrorSourceBlobNotExists,Message=The required Blob is missing. ContainerName: ${container}, path: ${path}.`);
      return [{ name: path, relative: fileName, size: blob.size }];
    }
    const folderPattern = glob(joinPath(wildcardFolderPath)), filePattern = glob(wildcardFileName ?? null);
    const patternLength = String(wildcardFolderPath ?? '').length + String(wildcardFileName ?? '').length;
    for (const item of listed) meter.work(64 + item.name.length * patternLength);
    return listed.map(item => ({ ...item, relative: root ? item.name.slice(root.length + 1) : item.name }))
      .filter(item => {
        const parts = item.relative.split('/');
        const base = parts.at(-1), directory = parts.slice(0, -1).join('/');
        if (folderPattern ? !folderPattern.test(directory) : !recursive && parts.length > 1) return false;
        return !filePattern || filePattern.test(base);
      })
      .map(item => ({ name: item.name, relative: item.relative, size: item.size }));
  }

  read(container, path) {
    this.authorize(container, path, false);
    const blob = this.router.serviceReadBlob({ accountName: this.account.accountName, containerName: container, blobName: path });
    if (!blob) throw new CopyError(`ErrorCode=UserErrorSourceBlobNotExists,Message=The required Blob is missing. ContainerName: ${container}, path: ${path}.`);
    return blob.body;
  }

  write(container, path, body, contentType) {
    this.authorize(container, path, true);
    if (!this.router.serviceContainerExists({ accountName: this.account.accountName, containerName: container })) {
      this.router.registerContainer({ accountName: this.account.accountName, containerName: container });
    }
    try {
      return this.router.serviceWriteBlob({ accountName: this.account.accountName, containerName: container, blobName: path, body, contentType });
    } catch (error) {
      throw new CopyError(`ErrorCode=AzureBlobOperationFailed,Message=Blob operation Failed. ContainerName: ${container}, path: ${path}. ${error.message}`);
    }
  }

  metadata({ container, folder, fileName }) {
    this.authorize(container, joinPath(folder, fileName), false);
    const accountName = this.account.accountName;
    if (!this.router.serviceContainerExists({ accountName, containerName: container })) return { exists: false };
    if (fileName) {
      const blob = this.router.serviceReadBlob({ accountName, containerName: container, blobName: joinPath(folder, fileName) });
      if (!blob) return { exists: false, itemName: fileName };
      return { exists: true, itemName: fileName, itemType: 'File', size: blob.size, lastModified: new Date(blob.lastModified).toISOString(),
        contentMD5: blob.contentMd5, body: blob.body };
    }
    const prefix = folder ? `${folder}/` : '';
    const listed = this.router.serviceListBlobs({ accountName, containerName: container, prefix });
    if (folder && !listed.length) return { exists: false, itemName: folder.split('/').at(-1) };
    const children = new Map();
    for (const item of listed) {
      const [head, ...rest] = item.name.slice(prefix.length).split('/');
      if (!children.has(head)) children.set(head, rest.length ? 'Folder' : 'File');
    }
    const lastModified = listed.map(item => new Date(item.lastModified).getTime()).reduce((max, value) => Math.max(max, value), 0);
    return { exists: true, itemName: folder ? folder.split('/').at(-1) : container, itemType: 'Folder',
      lastModified: new Date(lastModified || Date.now()).toISOString(),
      childItems: [...children].map(([name, type]) => ({ name, type })) };
  }
}

class HttpStore {
  constructor({ fetch, baseUrl, headers, resourceId = null }) {
    this.fetchImpl = fetch;
    this.resourceId = resourceId;
    this.baseUrl = baseUrl;
    this.headers = headers;
  }

  location(location) {
    const base = new URL(this.baseUrl.endsWith('/') ? this.baseUrl : `${this.baseUrl}/`);
    const resolved = new URL(String(location.relativeUrl ?? ''), base);
    if (resolved.origin !== base.origin) {
      throw new CopyError('ErrorCode=HttpInvalidLocation,Message=Relative URL must stay within the linked service origin.');
    }
    return { url: resolved.toString() };
  }

  async readUrl(url, settings = {}, meter = unmetered) {
    const additional = {};
    for (const line of String(settings.additionalHeaders ?? '').split(/\r?\n/)) {
      const index = line.indexOf(':');
      if (index > 0) additional[line.slice(0, index).trim()] = line.slice(index + 1).trim();
    }
    let response;
    try {
      response = await this.fetchImpl(url, { method: settings.requestMethod ?? 'GET', headers: { ...additional, ...this.headers },
        outbound: { feature: 'dataFactory', resourceId: this.resourceId },
        ...(settings.requestBody ? { body: String(settings.requestBody) } : {}) });
    } catch (error) {
      throw new CopyError(`ErrorCode=HttpRequestFailed,Message=The HTTP request to '${url}' failed: ${error.message}`);
    }
    if (!response.ok) throw new CopyError(`ErrorCode=HttpFileFailedToRead,Message=Failed to read data from http server. Check the error from http server: ${response.status} ${response.statusText}`);
    return readResponse(response, { meter, limit: meter.limited ? runLimits.fileBytes : Infinity,
      tooLarge: () => new RunLimitError(`The file at '${url}' is larger than the ${runLimits.fileBytes} bytes GlobalStack reads in evaluation mode.`) });
  }
}

export function quoteIdentifier(type, name) {
  return type === 'AzurePostgreSql' ? `"${String(name).replaceAll('"', '""')}"` : `[${String(name).replaceAll(']', ']]')}]`;
}

export function tableName(type, typeProperties) {
  if (typeProperties.tableName && !typeProperties.table) {
    const parts = String(typeProperties.tableName).split('.').map(part => part.replace(/^[[\]"]|[[\]"]$/g, ''));
    return parts.length > 1 ? { schema: parts[0], table: parts[1] } : { schema: type === 'AzurePostgreSql' ? 'public' : 'dbo', table: parts[0] };
  }
  return { schema: typeProperties.schema ?? (type === 'AzurePostgreSql' ? 'public' : 'dbo'), table: typeProperties.table };
}
