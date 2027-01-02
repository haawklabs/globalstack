import { dockerWorkloadsEnabled, DOCKER_WORKLOADS_ENV } from '../../packages/azure-data-plane/src/docker-workloads.mjs';
import { microsoftEulas, requireMicrosoftEula } from '../../packages/azure-data-plane/src/microsoft-eula.mjs';

/** Every listener the emulator can open: ready-message key, port variable, default port and optional host variable. */
export const endpointDefinitions = [
  { name: 'arm', label: 'Management API', env: 'GLOBALSTACK_ARM_PORT', port: 4770, hostEnv: 'GLOBALSTACK_ARM_HOST' },
  { name: 'blob', label: 'Blob storage', env: 'GLOBALSTACK_BLOB_PORT', port: 10000 },
  { name: 'queue', label: 'Queue storage', env: 'GLOBALSTACK_QUEUE_PORT', port: 10001 },
  { name: 'table', label: 'Table storage', env: 'GLOBALSTACK_TABLE_PORT', port: 10002 },
  { name: 'keyVault', label: 'Key Vault', env: 'GLOBALSTACK_KEY_VAULT_PORT', port: 10003 },
  { name: 'edge', label: 'Front Door and CDN', env: 'GLOBALSTACK_EDGE_PORT', port: 10004 },
  { name: 'appConfiguration', label: 'App Configuration', env: 'GLOBALSTACK_APP_CONFIGURATION_PORT', port: 8483 },
  { name: 'eventGrid', label: 'Event Grid', env: 'GLOBALSTACK_EVENT_GRID_PORT', port: 6010 },
  { name: 'functions', label: 'Functions', env: 'GLOBALSTACK_FUNCTIONS_PORT', port: 7071 },
  { name: 'kubernetes', label: 'AKS Kubernetes API', env: 'GLOBALSTACK_KUBERNETES_PORT', port: 10005 },
  { name: 'search', label: 'AI Search', env: 'GLOBALSTACK_SEARCH_PORT', port: 10006 },
  { name: 'apiManagement', label: 'API Management', env: 'GLOBALSTACK_API_MANAGEMENT_PORT', port: 10007 },
  { name: 'cognitive', label: 'Cognitive Services', env: 'GLOBALSTACK_COGNITIVE_PORT', port: 10008 },
  { name: 'portal', label: 'Local portal', env: 'GLOBALSTACK_PORTAL_PORT', port: 10010 },
  { name: 'appInsights', label: 'Application Insights', env: 'GLOBALSTACK_APP_INSIGHTS_PORT', port: 10011 },
  { name: 'entra', label: 'Entra authority', env: 'GLOBALSTACK_ENTRA_PORT', port: 10012 },
  { name: 'graph', label: 'Microsoft Graph', env: 'GLOBALSTACK_GRAPH_PORT', port: 10013 },
  { name: 'staticWebApps', label: 'Static Web Apps', env: 'GLOBALSTACK_STATIC_WEB_APPS_PORT', port: 10014 },
  { name: 'iotHub', label: 'IoT Hub', env: 'GLOBALSTACK_IOTHUB_PORT', port: 10015 },
  { name: 'imds', label: 'Instance metadata', env: 'GLOBALSTACK_IMDS_PORT', port: 10016, hostEnv: 'GLOBALSTACK_IMDS_HOST' },
  { name: 'databricks', label: 'Databricks workspace', env: 'GLOBALSTACK_DATABRICKS_PORT', port: 10017 },
  { name: 'containerApps', label: 'Container Apps ingress', env: 'GLOBALSTACK_CONTAINER_APPS_PORT', port: 10018 },
  { name: 'cosmos', label: 'Cosmos DB', env: 'GLOBALSTACK_COSMOS_PORT', port: 8081 },
  { name: 'iotHubMqtt', label: 'IoT Hub MQTT', env: 'GLOBALSTACK_IOTHUB_MQTT_PORT', port: 8883, scheme: 'mqtts' },
  { name: 'amqps', label: 'Messaging AMQPS', env: 'GLOBALSTACK_AMQPS_PORT', port: 5671, scheme: 'amqps' },
];

/** The grader listener. It is not in the list above: it opens only when its port variable is set, and it never follows GLOBALSTACK_HOST. */
export const graderEndpoint = { name: 'grader', label: 'Grader interface', env: 'GLOBALSTACK_GRADER_PORT', hostEnv: 'GLOBALSTACK_GRADER_HOST' };

/** True when the grader port variable asks for the grader listener. */
export function graderEnabled(env = process.env) {
  return ![undefined, '', 'off'].includes(env[graderEndpoint.env]);
}

export const sqlEndpoint = { name: 'sql', label: 'Azure SQL', env: 'GLOBALSTACK_SQL_PORT', port: 1433, scheme: 'tds' };
export const redisEndpoint = { name: 'redis', label: 'Azure Cache for Redis', env: 'GLOBALSTACK_REDIS_PORT', port: 6380, scheme: 'rediss' };
export const listenerDefinitions = [...endpointDefinitions, sqlEndpoint, redisEndpoint];

function engineSettings({ env: variable, label }, env) {
  const port = env[variable];
  if ([undefined, '', 'off'].includes(port)) return false;
  if (!/^\d+$/.test(port) || Number(port) > 65535) throw new Error(`${variable} must be a port number or "off".`);
  if (!dockerWorkloadsEnabled(env)) throw new Error(`${label} requires ${DOCKER_WORKLOADS_ENV}=1.`);
  return true;
}

export const redisSettings = (env = process.env) => engineSettings(redisEndpoint, env);

export function sqlSettings(env = process.env) {
  if (!engineSettings(sqlEndpoint, env)) return false;
  requireMicrosoftEula([microsoftEulas.sqlServer], env);
  return true;
}

const byName = new Map([...listenerDefinitions, graderEndpoint].map(definition => [definition.name, definition]));

/** Definition for one listener name. */
export function endpointDefinition(name) {
  const definition = byName.get(name);
  if (!definition) throw new Error(`Unknown GlobalStack endpoint: ${name}`);
  return definition;
}

/** Port a listener binds, from its variable or its default. */
export function configuredPort(name, env = process.env) {
  const definition = endpointDefinition(name);
  return Number(env[definition.env] ?? definition.port);
}

/** Host a listener binds, from its own variable, GLOBALSTACK_HOST or loopback. */
export function configuredHost(name, env = process.env) {
  const { hostEnv } = endpointDefinition(name);
  if (name === sqlEndpoint.name || name === redisEndpoint.name) return '127.0.0.1';
  if (name === graderEndpoint.name) return env[hostEnv] || '127.0.0.1';
  return (hostEnv && env[hostEnv]) || env.GLOBALSTACK_HOST || '127.0.0.1';
}
