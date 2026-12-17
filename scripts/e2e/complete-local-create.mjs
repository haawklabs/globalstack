import assert from 'node:assert/strict';

// These tests run with no injected delays. The first poll should finish the operation.
export async function completeLocalCreate(httpJson, port, response, initialState) {
  if (initialState) assert.equal(response.body.properties.provisioningState, initialState);
  const get = async header => {
    const url = new URL(response.headers[header]);
    assert.equal(url.origin, `http://127.0.0.1:${port}`);
    const result = await httpJson(port, 'GET', url.pathname + url.search);
    assert.equal(result.status, 200);
    return result.body;
  };
  assert.equal((await get('azure-asyncoperation')).status, 'Succeeded');
  const resource = await get('location');
  assert.equal(resource.properties.provisioningState, 'Succeeded');
  if (response.body.id) assert.equal(resource.id, response.body.id);
  return resource;
}
