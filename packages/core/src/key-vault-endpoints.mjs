import { localEndpointClient, storageEndpointBase } from './storage-endpoints.mjs';

const azureSuffix = 'vault.azure.net';

/** Suffix the Key Vault listeners accept next to vault.azure.net. */
export const loopbackKeyVaultSuffix = 'vault.localhost';

/**
 * Suffix for one caller. Terraform azurerm and the Azure CLI send secret requests to the vaultUri a vault reports,
 * so they get a vaultUri that leads back here.
 */
export function keyVaultEndpointSuffixFor(userAgent, host) {
  return localEndpointClient(userAgent, host) ? loopbackKeyVaultSuffix : null;
}

/** Vault name from a Host header under vault.azure.net or the loopback suffix. */
export function vaultFromHost(host) {
  const name = String(host ?? '').split(':')[0].toLowerCase();
  for (const domain of [azureSuffix, loopbackKeyVaultSuffix]) {
    const tail = `.${domain}`;
    if (name.endsWith(tail) && name.length > tail.length && !name.slice(0, -tail.length).includes('.')) return name.slice(0, -tail.length);
  }
  return null;
}

/** True when a Host header is exactly `<vault>.vault.localhost` with an optional port; the value is echoed into responses. */
export function isLoopbackVaultHost(host) {
  return /^[a-z0-9-]+\.vault\.localhost(:\d{1,5})?$/i.test(String(host ?? ''));
}

/** A vault.azure.net vaultUri moved to `suffix` on the origin the caller used; other values are returned unchanged. */
export function localVaultUri(vaultUri, origin, suffix) {
  const match = typeof vaultUri === 'string' ? /^https:\/\/([a-z0-9-]+)\.vault\.azure\.net\/$/i.exec(vaultUri) : null;
  if (!match) return vaultUri;
  const { scheme, domain } = storageEndpointBase(origin, suffix);
  return `${scheme}://${match[1]}.${domain}/`;
}
