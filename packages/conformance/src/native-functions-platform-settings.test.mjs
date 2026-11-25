import assert from 'node:assert/strict';
import test from 'node:test';
import { appServicePlatformSettings } from '../../azure-data-plane/src/native-functions-platform.mjs';

test('native Functions hosts receive the App Service host name and a per-site encryption key', () => {
  const site = { name: 'support-mcp', properties: {} };
  const first = appServicePlatformSettings(site), second = appServicePlatformSettings(site);
  assert.equal(first.WEBSITE_HOSTNAME, 'support-mcp.azurewebsites.net');
  assert.match(first.WEBSITE_AUTH_ENCRYPTION_KEY, /^[0-9A-F]{64}$/);
  assert.notEqual(first.WEBSITE_AUTH_ENCRYPTION_KEY, second.WEBSITE_AUTH_ENCRYPTION_KEY);
  assert.equal(appServicePlatformSettings({ name: 'x', properties: { defaultHostName: 'x.example.test' } }).WEBSITE_HOSTNAME, 'x.example.test');
});
