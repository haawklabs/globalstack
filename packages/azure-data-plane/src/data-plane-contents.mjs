import { restoreFileShares } from './file-storage-router.mjs';
import { decodeContents, encodeContents } from '../../core/src/state-codec.mjs';

// Twin payloads are JSON with reserved names such as $metadata and $dtId.
// Keep these separate from the state codec's type tags, including nested keys.
function mapGraph(graph, transform) {
  function mapValues(entries, fn) {
    if (!(entries instanceof Map)) throw new Error('Invalid graph collection');
    return new Map(Array.from(entries, ([id, value]) => [id, fn(value)]));
  }
  return {
    models: mapValues(graph.models, transform),
    twins: mapValues(graph.twins, transform),
    relationships: mapValues(graph.relationships, edges => mapValues(edges, transform)),
  };
}

function validateGraph({ models, twins, relationships }) {
  if (![models, twins, relationships].every(value => value instanceof Map)) throw new Error('Invalid graph collections');
  for (const [id, entry] of models) {
    if (typeof id !== 'string' || entry?.id !== id || (entry.model?.['@id'] ?? entry.model?.id) !== id) throw new Error('Invalid graph model');
  }
  for (const [id, twin] of twins) {
    const model = twin?.$metadata?.$model;
    if (typeof id !== 'string' || twin?.$dtId !== id || (model && !models.has(model))) throw new Error('Invalid twin');
  }
  for (const [source, edges] of relationships) {
    if (!(edges instanceof Map) || (edges.size && !twins.has(source))) throw new Error('Invalid relationship source');
    for (const [id, edge] of edges) {
      if (typeof id !== 'string' || edge?.$sourceId !== source || edge.$relationshipId !== id || !twins.has(edge.$targetId)) {
        throw new Error('Invalid graph relationship');
      }
    }
  }
}

const planes = [
  { section: 'digitalTwins', router: 'digitalTwinsRouter', records: 'instances', name: 'instanceName', fields: ['models', 'twins', 'relationships'] },
  { section: 'search', router: 'searchRouter', records: 'services', name: 'serviceName', fields: ['indexes'] },
  { section: 'storage', router: 'storageRouter', records: 'accounts', name: 'accountName', fields: ['containers', 'blobs', 'blobVersions', 'versioningEnabled', 'blobLogging', 'versionClock', 'queues', 'tables'] },
  { section: 'keyVault', router: 'keyVaultRouter', records: 'vaults', name: 'vaultName', fields: ['secrets', 'deletedSecrets', 'keys', 'certificates', 'deletedCertificates'] },
  { section: 'appConfiguration', router: 'appConfigurationRouter', records: 'stores', name: 'storeName', fields: ['keyValues'] },
];

/**
 * Saves and loads what the local data planes hold: blobs, queue messages, table entities, Key Vault secrets
 * and keys, and App Configuration key-values. An entry that cannot be saved or loaded is reported and skipped.
 */
export function createDataPlaneContents(routers, { onWarning = () => {} } = {}) {
  return {
    export() {
      const result = {};
      for (const plane of planes) {
        result[plane.section] = [];
        for (const record of routers[plane.router]?.[plane.records]?.values() ?? []) {
          try {
            if (plane.section === 'keyVault') routers.keyVaultRouter.store?.expireDeleted(record.deletedSecrets);
            const data = plane.section === 'digitalTwins' ? mapGraph(record, JSON.stringify)
              : Object.fromEntries(plane.fields.map(field => [field, record[field]]));
            if (plane.section === 'storage' && record.shares?.size) {
              data.fileAccountId = record.resourceId;
              data.shares = new Map([...record.shares].map(([name, { resourceId, root }]) => [name, { resourceId, root }]));
            }
            result[plane.section].push({ name: record[plane.name],
              ...(plane.section === 'digitalTwins' && record.id?.startsWith('/') ? { id: record.id } : {}),
              contents: encodeContents(data, `${plane.section}.${record[plane.name]}`) });
          } catch (error) { onWarning(`${plane.section} ${record[plane.name]} was not saved: ${error.message}`); }
        }
      }
      if (routers.registry) {
        result.registry = routers.registry.committed().map(([name, objects]) => ({ name, contents: encodeContents(objects) }));
      }
      return result;
    },
    import(saved) {
      if (routers.registry) {
        try { routers.registry.restore((saved?.registry ?? []).map(({ name, contents }) => [name, decodeContents(contents)])); }
        catch (error) { onWarning(`Registry contents were not loaded: ${error.message}`); }
      }
      for (const plane of planes) {
        const entries = saved?.[plane.section] ?? [];
        if (!Array.isArray(entries)) { onWarning(`${plane.section} contents are not a list; the section was skipped.`); continue; }
        for (const entry of entries) {
          const records = routers[plane.router]?.[plane.records];
          const name = String(entry?.name).toLowerCase();
          let record = records?.get(plane.section === 'digitalTwins' && typeof entry?.id === 'string' ? entry.id.toLowerCase() : name);
          if (!record && plane.section === 'digitalTwins' && entry?.id == null && records) {
            const matches = [...records.values()].filter(instance => instance.instanceName.toLowerCase() === name);
            if (matches.length === 1) [record] = matches;
          }
          if (!record) { onWarning(`${plane.section} ${entry?.name} has saved contents but no resource; the contents were skipped.`); continue; }
          try {
            const decoded = decodeContents(entry.contents);
            const contents = plane.section === 'digitalTwins' ? mapGraph(decoded, JSON.parse) : decoded;
            if (plane.section === 'digitalTwins') validateGraph(contents);
            if (plane.section === 'search') {
              if (!(contents.indexes instanceof Map)) throw new Error('Invalid Search index collection');
              for (const [name, index] of contents.indexes) {
                if (typeof name !== 'string' || index?.definition?.name !== name ||
                    !Array.isArray(index.definition.fields) || !(index.documents instanceof Map)) {
                  throw new Error('Invalid Search index');
                }
                // Index updates and queries must see the same schema after decoding.
                index.fields = index.definition.fields;
              }
            }
            // The codec serializes shared references independently. Certificate deletion
            // checks object identity so reconnect the live key to the current version.
            if (plane.section === 'keyVault' && contents.certificates) {
              for (const [id, entry] of contents.certificates) {
                const current = entry.versions.get(entry.current);
                if (!current?.key || !current.secret || current.secret.id !== contents.secrets.get(id)?.id) {
                  throw new Error('Invalid linked certificate version');
                }
                contents.keys.set(id, current.key);
              }
            }
            if (plane.section === 'storage') restoreFileShares(routers.storageRouter, record, contents.fileAccountId, contents.shares);
            for (const field of plane.fields) if (contents[field] !== undefined) record[field] = contents[field];
          } catch (error) { onWarning(`${plane.section} ${entry.name} was not loaded: ${error.message}`); }
        }
      }
    },
  };
}
