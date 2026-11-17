export function webApplicationSettingsListRoute(route) {
  if (route.providerNamespace.toLowerCase() !== 'microsoft.web') return null;
  const parts = route.typePath.split('/');
  if (parts.length !== 5 || parts[0].toLowerCase() !== 'sites' || parts[2].toLowerCase() !== 'config'
    || parts[3].toLowerCase() !== 'appsettings' || parts[4].toLowerCase() !== 'list') return null;
  return { subscriptionId: route.subscriptionId, resourceGroupName: route.resourceGroupName,
    providerNamespace: 'Microsoft.Web', typePath: `sites/${parts[1]}` };
}

// The native worker consumes this same stored site configuration. Deployment
// history is not an effective-settings source. This response can contain secrets.
export function webApplicationSettingsDictionary(site) {
  const settings = site.properties?.siteConfig?.appSettings ?? [];
  if (!Array.isArray(settings) || settings.some(item => !item || typeof item.name !== 'string'
    || typeof item.value !== 'string') || new Set(settings.map(item => item.name)).size !== settings.length) return null;
  const properties = Object.create(null);
  for (const item of settings) properties[item.name] = item.value;
  return { id: `${site.id}/config/appsettings`, name: 'appsettings', type: 'Microsoft.Web/sites/config',
    properties };
}
