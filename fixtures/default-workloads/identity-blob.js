// Reads and writes blobs with the workload's managed identity, the way an app does on Azure.
async function token() {
  const query = new URLSearchParams({ resource: 'https://storage.azure.com/', 'api-version': '2019-08-01', client_id: process.env.AZURE_CLIENT_ID });
  const response = await fetch(`${process.env.IDENTITY_ENDPOINT}?${query}`, { headers: { 'x-identity-header': process.env.IDENTITY_HEADER } });
  if (!response.ok) throw new Error(`Managed identity answered ${response.status}`);
  return (await response.json()).access_token;
}

async function blob(method, path, body) {
  const response = await fetch(`${process.env.BLOB_ENDPOINT.replace(/\/$/, '')}/${path}`, { method, body, headers: {
    authorization: `Bearer ${await token()}`, 'x-ms-version': '2023-11-03', 'x-ms-date': new Date().toUTCString(),
    ...(method === 'PUT' ? { 'x-ms-blob-type': 'BlockBlob', 'content-type': 'text/plain' } : {}) } });
  const text = await response.text();
  return { status: response.status, text: response.ok ? text : '' };
}

module.exports = { blob };
