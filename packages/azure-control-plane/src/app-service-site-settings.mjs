import { appServicePublishingCredentials } from '../../core/src/app-service-sites.mjs';
import { capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';
import { appServiceError } from './provider-validation-support.mjs';

// Default bodies captured from Azure on 2026-12-09 for a new Linux site.
const defaults = {
  logs: {
    applicationLogs: { azureBlobStorage: { level: 'Off', retentionInDays: null, sasUrl: null },
      azureTableStorage: { level: 'Off', sasUrl: null }, fileSystem: { level: 'Off' } },
    detailedErrorMessages: { enabled: false },
    failedRequestsTracing: { enabled: false },
    httpLogs: { azureBlobStorage: { enabled: false, retentionInDays: null, sasUrl: null },
      fileSystem: { enabled: false, retentionInDays: null, retentionInMb: 35 } },
  },
  authsettingsV2: { platform: { enabled: false } },
  authsettings: Object.fromEntries([
    ...['aadClaimsAuthorization', 'additionalLoginParams', 'allowedAudiences', 'allowedExternalRedirectUrls', 'clientId', 'clientSecret',
      'clientSecretCertificateThumbprint', 'clientSecretSettingName'].map(key => [key, null]),
    ['configVersion', 'v1'], ['defaultProvider', null], ['enabled', false],
    ...['facebookAppId', 'facebookAppSecret', 'facebookAppSecretSettingName', 'facebookOAuthScopes', 'gitHubClientId', 'gitHubClientSecret',
      'gitHubClientSecretSettingName', 'gitHubOAuthScopes', 'googleClientId', 'googleClientSecret', 'googleClientSecretSettingName',
      'googleOAuthScopes'].map(key => [key, null]),
    ['isAadAutoProvisioned', false],
    ...['issuer', 'microsoftAccountClientId', 'microsoftAccountClientSecret', 'microsoftAccountClientSecretSettingName', 'microsoftAccountOAuthScopes',
      'tokenStoreEnabled', 'twitterConsumerKey', 'twitterConsumerSecret', 'twitterConsumerSecretSettingName', 'unauthenticatedClientAction'].map(key => [key, null]),
  ]),
  metadata: {},
  azurestorageaccounts: {},
};
// How each config document is read: with GET, or with POST .../list because it can hold secrets.
const configNames = new Map([['logs', 'get'], ['authsettingsv2', 'get'], ['authsettings', 'list'], ['metadata', 'list'], ['azurestorageaccounts', 'list']]);
const canonical = { logs: 'logs', authsettingsv2: 'authsettingsV2', authsettings: 'authsettings', metadata: 'metadata', azurestorageaccounts: 'azurestorageaccounts' };
const policyNames = new Set(['ftp', 'scm']);
const ok = body => ({ status: 200, body });
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Serves the site settings documents Terraform azurerm reads and writes next to a site and reads next to a slot: logs, auth settings,
 * metadata, storage mounts, the backup configuration and the basic publishing credential policies.
 * Returns null for anything else. The documents are stored; they do not change how the local site runs.
 */
export async function handleSiteSettingsArm({ store, providerRoute, method, readBody, apiVersion }) {
  if (providerRoute.providerNamespace.toLowerCase() !== 'microsoft.web') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts[0].toLowerCase() !== 'sites' || parts.length < 4) return null;
  const slotted = parts[2].toLowerCase() === 'slots';
  const sitePath = parts.slice(0, slotted ? 4 : 2).join('/'), siteType = slotted ? 'Microsoft.Web/sites/slots' : 'Microsoft.Web/sites';
  const rest = parts.slice(slotted ? 4 : 2).map(part => part.toLowerCase());
  const isPolicy = rest[0] === 'basicpublishingcredentialspolicies' && rest.length === 2 && policyNames.has(rest[1]);
  const isBackup = rest[0] === 'config' && rest[1] === 'backup';
  const isConfig = rest[0] === 'config' && configNames.has(rest[1]);
  if (!isPolicy && !isBackup && !isConfig) return null;
  const dictionary = ['metadata', 'azurestorageaccounts'].includes(rest[1]);
  if (method === 'GET' && rest.length === 2 && (isBackup || dictionary)) {
    return { status: 405, body: { error: { code: 'MethodNotAllowed', message: `Use POST config/${rest[1]}/list to read this configuration.` } } };
  }
  const siteId = `/subscriptions/${providerRoute.subscriptionId}/resourceGroups/${providerRoute.resourceGroupName}/providers/Microsoft.Web/${sitePath}`;
  const site = store.resources.get(siteId.toLowerCase());
  if (!site) {
    return { status: 404, body: { error: { code: 'ResourceNotFound',
      message: `The Resource 'Microsoft.Web/${sitePath}' under resource group '${providerRoute.resourceGroupName}' was not found.` } } };
  }
  // The general resource path stores the config documents of a slot.
  const plain = slotted && !isPolicy;
  if (plain && method === 'PUT') return null;
  const stored = path => {
    const properties = store.resources.get(`${site.id}/${path}`.toLowerCase())?.properties;
    if (!plain || !properties) return properties?.document;
    // State saved by an earlier version holds a provisioning state among the entries.
    const { provisioningState, ...document } = properties;
    return isBackup || dictionary ? document : { ...defaults[canonical[rest[1]]], ...document };
  };
  const save = (path, document) => store.putResource({ ...providerRoute, typePath: `${sitePath}/${path}`, apiVersion,
    body: { properties: { document } }, capability: capabilityForResourceType(`${siteType}/config`) });

  if (isPolicy) {
    const body = properties => ({ id: `${site.id}/basicPublishingCredentialsPolicies/${rest[1]}`, name: rest[1],
      type: `${siteType}/basicPublishingCredentialsPolicies`, location: site.location, properties });
    const path = `basicPublishingCredentialsPolicies/${rest[1]}`;
    if (method === 'GET') return ok(body(stored(path) ?? { allow: true }));
    if (method !== 'PUT') return null;
    const requested = (await readBody())?.properties;
    if (!object(requested) || typeof requested.allow !== 'boolean') return appServiceError(400, 'BadRequest', "The parameter 'allow' must be a boolean.");
    save(path, { allow: requested.allow });
    return ok(body({ allow: requested.allow }));
  }

  if (isBackup) {
    if (rest.length === 3 && rest[2] === 'list' && method === 'POST') {
      const saved = plain && stored('config/backup');
      if (saved) return ok({ id: `${site.id}/config/backup`, name: 'backup', type: `${siteType}/config`, location: site.location, properties: structuredClone(saved) });
      return appServiceError(404, 'NotFound', `Backup configuration not found for site '${slotted ? parts[1] : site.name}' with slot '${slotted ? parts[3] : 'Production'}'`);
    }
    return null;
  }

  const name = canonical[rest[1]], path = `config/${name}`;
  const body = properties => ({ id: `${site.id}/config/${name}`, name, type: `${siteType}/config`, location: site.location, properties });
  // The site itself holds the mounts. An earlier version kept what this document was given apart from them.
  const current = () => structuredClone((name === 'azurestorageaccounts' ? site.properties?.siteConfig?.azureStorageAccounts : stored(path)) ?? defaults[name]);
  const readWith = configNames.get(rest[1]);
  if (rest.length === 3 && rest[2] === 'list' && method === 'POST' && readWith === 'list') return ok(body(current()));
  if (rest.length !== 2) return null;
  if (method === 'GET' && readWith === 'get') return ok(body(current()));
  if (method !== 'PUT' || name === 'azurestorageaccounts') return null;
  const requested = (await readBody())?.properties;
  if (!object(requested)) return appServiceError(400, 'BadRequest', "Missing 'properties'");
  // Dictionaries are replaced whole; the structured documents keep defaults for what the request leaves out.
  const document = dictionary ? requested : { ...defaults[name], ...requested };
  save(path, document);
  return ok(body(structuredClone(document)));
}

const xml = value => String(value).replace(/[&<>"]/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[character]));

/**
 * Answers `POST .../sites/<name>/publishxml` with the publishing profile document, or returns null for other requests.
 * The layout follows the profile Azure downloads: Web Deploy, FTP and Zip Deploy entries with the site's publishing credentials.
 */
export function sitePublishProfile({ store, providerRoute, method }) {
  if (providerRoute.providerNamespace.toLowerCase() !== 'microsoft.web' || method !== 'POST') return null;
  const parts = providerRoute.typePath.split('/');
  if (parts.length !== 3 || parts[0].toLowerCase() !== 'sites' || parts[2].toLowerCase() !== 'publishxml') return null;
  const site = store.resources.get(`/subscriptions/${providerRoute.subscriptionId}/resourceGroups/${providerRoute.resourceGroupName}/providers/Microsoft.Web/sites/${parts[1]}`.toLowerCase());
  if (!site) {
    return { status: 404, body: { error: { code: 'ResourceNotFound', message: `The Resource 'Microsoft.Web/sites/${parts[1]}' under resource group '${providerRoute.resourceGroupName}' was not found.` } } };
  }
  const { publishingUserName, publishingPassword } = appServicePublishingCredentials(site);
  const host = site.properties?.defaultHostName ?? `${site.name}.azurewebsites.net`;
  const scm = host.replace(/\.azurewebsites\.net$/, '.scm.azurewebsites.net');
  const profile = (title, publishMethod, publishUrl, extra = '') => `<publishProfile profileName="${xml(`${site.name} - ${title}`)}" publishMethod="${publishMethod}" publishUrl="${xml(publishUrl)}"${extra}`
    + ` userName="${xml(publishingUserName)}" userPWD="${xml(publishingPassword)}" destinationAppUrl="http://${xml(host)}" SQLServerDBConnectionString="" mySQLDBConnectionString=""`
    + ' hostingProviderForumLink="" controlPanelLink="https://portal.azure.com" webSystem="WebSites"><databases /></publishProfile>';
  return { status: 200, xml: `<publishData>${profile('Web Deploy', 'MSDeploy', `${scm}:443`, ` msdeploySite="${xml(site.name)}"`)}`
    + `${profile('FTP', 'FTP', `ftps://${host.replace(/\.azurewebsites\.net$/, '.ftp.azurewebsites.windows.net')}/site/wwwroot`, ' ftpPassiveMode="True"')}`
    + `${profile('Zip Deploy', 'ZipDeploy', `${scm}:443`)}</publishData>` };
}
