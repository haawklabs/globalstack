import { publicDeployment } from '../../core/src/resource-store.mjs';

// Pending jobs stay in memory until they start or are canceled.
export function deploymentQueue(store, delay) {
  if (!Number.isInteger(delay) || delay < 0 || delay > 30000) throw new Error('Invalid GLOBALSTACK_DEPLOYMENT_QUEUE_MS (0..30000).');
  const pending = new Map();
  const key = scope => JSON.stringify([scope.subscriptionId, scope.resourceGroupName, scope.deploymentName]).toLowerCase();
  const group = scope => store.resourceGroups.get(('/subscriptions/' + scope.subscriptionId + '/resourceGroups/' + scope.resourceGroupName).toLowerCase());
  return {
    list(prefix) {
      const records = new Map(store.deployments);
      for (const { owner, record } of pending.values()) {
        if (store.resourceGroups.get(owner.id.toLowerCase()) === owner) records.set(record.id.toLowerCase(), record);
      }
      return [...records].filter(([id]) => id.startsWith(prefix)).map(([, entry]) => publicDeployment(entry));
    },
    current(scope) {
      const item = pending.get(key(scope));
      return item?.owner === group(scope) ? item : undefined;
    },
    async wait(scope, res, authorize) {
      const owner = group(scope);
      if (!owner || !delay) return true;
      const id = key(scope);
      const record = { name: scope.deploymentName, type: 'Microsoft.Resources/deployments',
        id: owner.id + '/providers/Microsoft.Resources/deployments/' + scope.deploymentName,
        properties: { provisioningState: 'Running', timestamp: new Date().toISOString() } };
      const { promise, resolve } = Promise.withResolvers();
      const closed = () => resolve(false);
      const timer = setTimeout(resolve, delay, true);
      const job = { record, owner, cancel() {
        store.putDeployment({ ...scope, body: { properties: { provisioningState: 'Canceled', timestamp: new Date().toISOString() } } });
        store.putDeploymentOperations({ ...scope, operations: [] });
        pending.delete(id);
        resolve(false);
      } };
      pending.set(id, job);
      res.once('close', closed);
      try {
        if (!await promise || res.destroyed) return false;
        const allowed = await authorize();
        if (res.destroyed || group(scope) !== owner || pending.get(id) !== job) return false;
        return allowed ? true : 'denied';
      } finally {
        clearTimeout(timer);
        res.off('close', closed);
        if (pending.get(id) === job) pending.delete(id);
      }
    },
  };
}
