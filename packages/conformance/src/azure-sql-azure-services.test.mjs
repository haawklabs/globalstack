import assert from 'node:assert/strict';
import test from 'node:test';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { sqlFirewallAllows } from '../../azure-data-plane/src/azure-sql-gateway.mjs';

test('the Azure services firewall rule admits only platform-hosted workloads', () => {
  const store = new ResourceStore();
  const serverId = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/g/providers/Microsoft.Sql/servers/s';
  const id = `${serverId}/firewallRules/AllowAllWindowsAzureIps`;
  store.resources.set(id.toLowerCase(), { id, type: 'Microsoft.Sql/servers/firewallRules', properties: { startIpAddress: '0.0.0.0', endIpAddress: '0.0.0.0' } });
  assert.equal(sqlFirewallAllows(store, serverId, '192.168.96.2'), false);
  assert.equal(sqlFirewallAllows(store, serverId, '192.168.96.2', { azureServices: true }), true);
  store.resources.delete(id.toLowerCase());
  assert.equal(sqlFirewallAllows(store, serverId, '192.168.96.2', { azureServices: true }), false);
});
