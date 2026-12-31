const pattern = /^(\/subscriptions\/[^/]+\/resourcegroups\/[^/]+(?:\/providers\/.+)?)\/providers\/microsoft\.resources\/tags\/default$/i;

/**
 * Serves the tags of a resource group or resource at `<scope>/providers/Microsoft.Resources/tags/default`.
 * Returns null for other paths. The response shape was captured from Azure (api-version 2024-11-01).
 */
export function handleScopeTags({ store, method, pathname, body }) {
  const match = pattern.exec(pathname);
  if (!match) return null;
  const scope = match[1];
  const isGroup = scope.split('/').length === 5;
  const target = (isGroup ? store.resourceGroups : store.resources).get(scope.toLowerCase());
  if (!target) {
    return isGroup
      ? { status: 404, body: { error: { code: 'ResourceGroupNotFound', message: `Resource group '${scope.split('/')[4]}' could not be found.` } } }
      : { status: 404, body: { error: { code: 'ResourceNotFound', message: `The Resource '${scope.split('/').slice(6).join('/')}' under resource group '${scope.split('/')[4]}' was not found.` } } };
  }
  const reply = () => ({ status: 200, body: { id: `${target.id}/providers/Microsoft.Resources/tags/default`, name: 'default', type: 'Microsoft.Resources/tags', properties: { tags: { ...(target.tags ?? {}) } } } });
  if (method === 'GET') return reply();
  if (target.type === 'Microsoft.Storage/storageAccounts/blobServices/containers/immutabilityPolicies') {
    return { status: 400, body: { error: { code: 'InvalidRequestContent', message: 'Immutability policies do not support tags.' } } };
  }
  if (target.type === 'Microsoft.Insights/privateLinkScopes/scopedResources') {
    return { status: 400, body: { error: { code: 'InvalidRequestContent', message: 'Scoped resources do not support tags.' } } };
  }
  if (method === 'DELETE') { store.change(target, { tags: {} }); return { status: 200, body: null }; }
  if (method !== 'PUT' && method !== 'PATCH') return { status: 405, body: { error: { code: 'MethodNotAllowed', message: 'Tags support GET, PUT, PATCH and DELETE.' } } };
  const operation = method === 'PUT' ? 'replace' : typeof body?.operation === 'string' ? body.operation.toLowerCase() : '';
  const tags = body?.properties?.tags;
  if (tags === null || typeof tags !== 'object' || Array.isArray(tags) || Object.values(tags).some(value => typeof value !== 'string' && !(operation === 'delete' && value === null))) {
    return { status: 400, body: { error: { code: 'InvalidRequestContent', message: 'The request content was invalid: properties.tags must be an object of strings.' } } };
  }
  if (operation === 'replace') store.change(target, { tags: { ...tags } });
  else if (operation === 'merge') {
    // Azure keeps the stored spelling when a name matches without regard to case.
    const given = new Map(Object.entries(tags).map(([name, value]) => [name.toLowerCase(), value]));
    const matched = new Set(), merged = [];
    for (const [name, value] of Object.entries(target.tags ?? {})) {
      const key = name.toLowerCase();
      if (!given.has(key)) merged.push([name, value]);
      else if (!matched.has(key)) { matched.add(key); merged.push([name, given.get(key)]); }
    }
    const added = Object.entries(tags).filter(([name]) => !matched.has(name.toLowerCase()));
    store.change(target, { tags: Object.fromEntries([...merged, ...added]) });
  } else if (operation === 'delete') {
    const given = new Map(Object.entries(tags).map(([name, value]) => [name.toLowerCase(), value]));
    const kept = Object.entries(target.tags ?? {}).filter(([name, value]) => {
      const requested = given.get(name.toLowerCase());
      return requested !== null && requested !== value;
    });
    store.change(target, { tags: Object.fromEntries(kept) });
  } else return { status: 400, body: { error: { code: 'InvalidTagsPatchOperation', message: "The tags patch operation must be 'Merge', 'Replace' or 'Delete'." } } };
  return reply();
}
