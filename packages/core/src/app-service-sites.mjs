import { createHash } from 'node:crypto';

const lower = value => String(value ?? '').toLowerCase();
const kindParts = kind => lower(kind).split(',').map(part => part.trim()).filter(Boolean);

// Built-in Linux stacks run on official language images with an Oryx-like start command, not on the App Service images.
export const appServiceStacks = Object.freeze({
  'node|20-lts': { runtime: 'node', image: 'node:20-bookworm-slim', port: 8080 },
  'node|22-lts': { runtime: 'node', image: 'node:22-bookworm-slim', port: 8080 },
  'python|3.12': { runtime: 'python', image: 'python:3.12-slim-bookworm', port: 8000 },
  'dotnetcore|8.0': { runtime: 'dotnet', image: 'mcr.microsoft.com/dotnet/aspnet:8.0', port: 8080 },
  'java|21-java21': { runtime: 'java', image: 'eclipse-temurin:21-jre', port: 8080 },
});

export function isWebAppKind(kind) {
  const parts = kindParts(kind);
  return parts.includes('app') && !parts.includes('functionapp') && !parts.includes('workflowapp');
}

export function webAppHostNames(resource) {
  const host = lower(resource?.properties?.defaultHostName);
  if (!host.endsWith('.azurewebsites.net')) return null;
  return { host, scmHost: host.replace(/\.azurewebsites\.net$/, '.scm.azurewebsites.net') };
}

// Decides how a web app or slot record runs locally. Records that cannot run carry the reason.
export function describeWebApp(resource) {
  const parts = kindParts(resource?.kind);
  if (!isWebAppKind(resource?.kind)) return { mode: 'unsupported', reason: 'The site is not an App Service web app.' };
  if (!parts.includes('linux')) {
    return { mode: 'unsupported', platform: 'windows',
      reason: 'Windows web apps are stored as records only; GlobalStack does not run Windows App Service workers.' };
  }
  const fx = String(resource?.properties?.siteConfig?.linuxFxVersion ?? '').trim();
  if (!fx) return { mode: 'unsupported', platform: 'linux', reason: 'A Linux web app needs siteConfig.linuxFxVersion to select a runtime stack or container image.' };
  const docker = /^DOCKER\|(\S+)$/i.exec(fx);
  if (docker) return { mode: 'container', platform: 'linux', image: docker[1] };
  if (/^(COMPOSE|KUBE)\|/i.test(fx)) {
    return { mode: 'unsupported', platform: 'linux', reason: 'Multi-container (COMPOSE or KUBE) web apps are stored as records only.' };
  }
  const stack = appServiceStacks[lower(fx)];
  if (stack) return { mode: 'stack', platform: 'linux', stack: fx.toUpperCase(), ...stack };
  return { mode: 'unsupported', platform: 'linux',
    reason: `The ${fx} runtime stack is stored as a record only. Locally run stacks: ${Object.keys(appServiceStacks).map(key => key.toUpperCase()).join(', ')}, and DOCKER|<image>.` };
}

// Always On, access restrictions, CORS, TLS and network settings stay with their slot during a swap.
const slotSpecificSiteConfig = new Set(['alwaysOn', 'ipSecurityRestrictions', 'ipSecurityRestrictionsDefaultAction', 'scmIpSecurityRestrictions',
  'scmIpSecurityRestrictionsDefaultAction', 'scmIpSecurityRestrictionsUseMain', 'cors', 'vnetName', 'vnetRouteAllEnabled',
  'minTlsVersion', 'scmMinTlsVersion', 'ftpsState', 'http20Enabled', 'publicNetworkAccess']);

export function isStickyAppSetting(name, slotConfigNames) {
  return (slotConfigNames?.appSettingNames ?? []).includes(name) || /_EXTENSION_VERSION$/i.test(name);
}

function swapList(own = [], other = [], sticky, key = 'name') {
  return [...own.filter(item => sticky(item[key])), ...other.filter(item => !sticky(item[key]))];
}

/**
 * Returns the siteConfig each slot holds after a swap: swappable configuration and non-sticky settings move with
 * the content, slot-sticky settings (slotConfigNames) and slot-specific configuration stay where they were.
 */
export function swapSiteConfigs(sourceConfig = {}, targetConfig = {}, slotConfigNames = {}) {
  const stickySetting = name => isStickyAppSetting(name, slotConfigNames);
  const stickyConnection = name => (slotConfigNames?.connectionStringNames ?? []).includes(name);
  const build = (own, other) => {
    const result = {};
    for (const [key, value] of Object.entries(other)) if (!slotSpecificSiteConfig.has(key)) result[key] = structuredClone(value);
    for (const [key, value] of Object.entries(own)) if (slotSpecificSiteConfig.has(key)) result[key] = structuredClone(value);
    const settings = swapList(own.appSettings, other.appSettings, stickySetting);
    const connections = swapList(own.connectionStrings, other.connectionStrings, stickyConnection);
    if (settings.length || own.appSettings || other.appSettings) result.appSettings = structuredClone(settings);
    if (connections.length || own.connectionStrings || other.connectionStrings) result.connectionStrings = structuredClone(connections);
    return result;
  };
  return { source: build(sourceConfig, targetConfig), target: build(targetConfig, sourceConfig) };
}

const connectionPrefixes = { mysql: 'MYSQLCONNSTR_', sqlserver: 'SQLCONNSTR_', sqlazure: 'SQLAZURECONNSTR_', custom: 'CUSTOMCONNSTR_',
  notificationhub: 'NOTIFICATIONHUBCONNSTR_', servicebus: 'SERVICEBUSCONNSTR_', eventhub: 'EVENTHUBCONNSTR_', apihub: 'APIHUBCONNSTR_',
  docdb: 'DOCDBCONNSTR_', rediscache: 'REDISCACHECONNSTR_', postgresql: 'POSTGRESQLCONNSTR_' };
export const connectionStringTypes = ['MySql', 'SQLServer', 'SQLAzure', 'Custom', 'NotificationHub', 'ServiceBus', 'EventHub', 'ApiHub', 'DocDb', 'RedisCache', 'PostgreSQL'];

export function connectionStringVariable(name, type) {
  return `${connectionPrefixes[lower(type)] ?? 'CUSTOMCONNSTR_'}${String(name).replace(/[^A-Za-z0-9_]/g, '_')}`;
}

// Deterministic local publishing (Kudu basic auth) credentials: $app, or $app__slot for a slot.
export function appServicePublishingCredentials(resource) {
  const [site, slot] = String(resource?.name ?? '').split('/');
  return { publishingUserName: `$${slot ? `${site}__${slot}` : site}`,
    publishingPassword: createHash('sha256').update(`globalstack:app-service:publishing:${lower(resource?.id)}`).digest('base64url').slice(0, 40) };
}
