import { withoutSurrounding } from './trim-run.mjs';
const azureSuffix = 'core.windows.net';

/** Hostname suffix that replaces core.windows.net in storage endpoints, or null when storage keeps Azure hostnames. */
export function storageEndpointSuffix(env = process.env) {
  const value = withoutSurrounding(String(env.GLOBALSTACK_STORAGE_ENDPOINT_SUFFIX ?? '').trim().toLowerCase(), '.');
  if (!value) return null;
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(value)) {
    throw new Error('GLOBALSTACK_STORAGE_ENDPOINT_SUFFIX must be a DNS name such as localhost');
  }
  return value;
}

/** Suffix the storage listeners accept next to core.windows.net when none is configured. */
export const loopbackStorageSuffix = 'localhost';

/**
 * True for tools that follow the endpoints a resource reports: Terraform azurerm, the Azure CLI and Azure PowerShell.
 * A caller that addressed `management.azure.com`, as through the proxy for Azure hostnames, reaches Azure names and keeps them.
 */
export function localEndpointClient(userAgent, host) {
  if (/^management\.azure\.com\.?(:\d+)?$/i.test(String(host ?? ''))) return false;
  return /\bterraform-provider-azurerm\/|\bAZURECLI\/|\bAzurePowershell\//.test(String(userAgent ?? ''));
}

/**
 * Suffix for one caller. Terraform azurerm signs data-plane requests to whatever endpoints the account reports,
 * so it always gets endpoints that lead back here, configured or not.
 */
export function storageEndpointSuffixFor(userAgent, configured = null, host) {
  return configured ?? (localEndpointClient(userAgent, host) ? loopbackStorageSuffix : null);
}

/** Account name from a storage Host header under core.windows.net or the configured suffix. */
export function storageAccountFromHost(host, service, suffix = null) {
  const name = String(host ?? '').split(':')[0].toLowerCase();
  for (const domain of [azureSuffix, suffix]) {
    const tail = `.${service}.${domain}`;
    if (domain && name.endsWith(tail) && name.length > tail.length) return name.slice(0, -tail.length);
  }
  return null;
}

/** Service label (blob, queue, ...) of a Host header shaped `<account>.<service>.<suffix>`, or null. */
export function storageServiceFromHost(host, suffix) {
  if (!suffix) return null;
  const name = String(host ?? '').split(':')[0].toLowerCase();
  if (!name.endsWith(`.${suffix}`)) return null;
  const labels = name.slice(0, -suffix.length - 1).split('.');
  return labels.length === 2 && labels[0] && labels[1] ? labels[1] : null;
}

/** Scheme and domain (suffix plus the origin's port) that storage endpoints use when reached through `origin`. */
export function storageEndpointBase(origin, suffix) {
  const port = /:(\d+)$/.exec(origin)?.[1];
  return { scheme: /^https:/i.test(origin) ? 'https' : 'http', domain: port ? `${suffix}:${port}` : suffix };
}

/**
 * Storage account endpoints moved from core.windows.net to the configured suffix on the origin the caller used,
 * so a client that follows them comes back to this emulator.
 */
export function localStorageEndpoints(endpoints, origin, suffix) {
  if (!endpoints || typeof endpoints !== 'object') return endpoints;
  const { scheme, domain } = storageEndpointBase(origin, suffix);
  const move = value => {
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, move(item)]));
    const match = typeof value === 'string' ? /^https:\/\/([a-z0-9-]+\.[a-z]+)\.core\.windows\.net\/$/.exec(value) : null;
    return match ? `${scheme}://${match[1]}.${domain}/` : value;
  };
  return move(endpoints);
}
