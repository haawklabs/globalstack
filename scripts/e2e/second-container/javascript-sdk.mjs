import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { ClientSecretCredential } from '@azure/identity';
import { ResourceManagementClient } from '@azure/arm-resources';
import { StorageManagementClient } from '@azure/arm-storage';
import { BlobServiceClient, StorageSharedKeyCredential } from '@azure/storage-blob';

for (const name of ['@azure/arm-resources', '@azure/arm-storage', '@azure/identity', '@azure/storage-blob']) {
  const { version } = JSON.parse(readFileSync(new URL(`./node_modules/${name}/package.json`, import.meta.url)));
  console.log(`version: ${name} ${version}`);
}
const env = process.env;
const subscription = env.AZURE_SUBSCRIPTION_ID;
assert.equal(env.HTTPS_PROXY, 'http://globalstack:4770');
assert.equal(subscription, '00000000-0000-0000-0000-000000000000');
const credential = new ClientSecretCredential(env.AZURE_TENANT_ID, env.AZURE_CLIENT_ID, env.AZURE_CLIENT_SECRET);
const arm = new ResourceManagementClient(credential, subscription);
const storage = new StorageManagementClient(credential, subscription);
const group = 'gsc-js-rg', account = 'gscjsstore01';

await arm.resourceGroups.createOrUpdate(group, { location: 'eastus' });
try {
  await storage.storageAccounts.create(group, account, {
    location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' },
  });
  const id = `/subscriptions/${subscription}/resourceGroups/${group}/providers/Microsoft.Storage/storageAccounts/${account}`;
  assert.equal((await arm.resources.getById(id, "2023-05-01")).name, account);
  const { keys } = await storage.storageAccounts.listKeys(group, account);
  const client = new BlobServiceClient(`https://${account}.blob.core.windows.net`, new StorageSharedKeyCredential(account, keys[0].value));
  const container = client.getContainerClient('data');
  await container.create();
  const blob = container.getBlockBlobClient('invoice.txt');
  const writeAndRead = async text => {
    await blob.uploadData(Buffer.from(text));
    assert.equal((await blob.downloadToBuffer()).toString(), text);
  };
  await writeAndRead('original');
  await writeAndRead('updated');
  await blob.delete();
  await assert.rejects(blob.getProperties(), { statusCode: 404 });
  await writeAndRead('recovered');
  console.log("Blob create, overwrite, delete, 404 and recovery passed.");
} finally {
  await arm.resourceGroups.delete(group);
}
await assert.rejects(arm.resourceGroups.get(group), { statusCode: 404 });
console.log('Storage lifecycle and resource group cleanup passed.');
console.log("rehearsal: completed");
