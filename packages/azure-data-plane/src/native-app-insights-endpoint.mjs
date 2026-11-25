const azureIngestionHost = /^[a-z0-9-]{1,63}\.in\.applicationinsights\.azure\.com$/;

/**
 * Reads APPLICATIONINSIGHTS_CONNECTION_STRING from app settings and returns the Azure ingestion host a
 * native workload should resolve to the platform. A connection string that already points at a local
 * endpoint is mapped to a fixed Azure-shaped host so the workload still uses TLS and an Azure name.
 */
export function resolveNativeAppInsightsEndpoint(settings) {
  const value = settings?.APPLICATIONINSIGHTS_CONNECTION_STRING;
  if (typeof value !== 'string' || !value) return null;
  const parts = Object.fromEntries(value.split(';').filter(Boolean).map(part => {
    const index = part.indexOf('=');
    return [part.slice(0, index).trim().toLowerCase(), part.slice(index + 1).trim()];
  }));
  if (!/^[0-9a-f-]{32,36}$/i.test(parts.instrumentationkey ?? '')) throw new Error('APPLICATIONINSIGHTS_CONNECTION_STRING must include an instrumentation key');
  let hostname = 'local.in.applicationinsights.azure.com';
  if (parts.ingestionendpoint) {
    const endpoint = new URL(parts.ingestionendpoint);
    if (azureIngestionHost.test(endpoint.hostname)) hostname = endpoint.hostname;
  }
  return { hostname, connectionString: value };
}

/** Rewrites the ingestion and live endpoints of a connection string to the platform-served host and port. */
export function localizeConnectionString(connectionString, hostname, port) {
  const endpoint = `https://${hostname}:${port}/`;
  const parts = connectionString.split(';').filter(Boolean)
    .filter(part => !/^\s*(ingestionendpoint|liveendpoint)\s*=/i.test(part));
  return [...parts, `IngestionEndpoint=${endpoint}`, `LiveEndpoint=${endpoint}`].join(';');
}
