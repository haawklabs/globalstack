import { decodeContents, encodeContents } from '../../core/src/state-codec.mjs';

const planes = [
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
            result[plane.section].push({ name: record[plane.name],
              contents: encodeContents(Object.fromEntries(plane.fields.map(field => [field, record[field]])), `${plane.section}.${record[plane.name]}`) });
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
        for (const entry of saved?.[plane.section] ?? []) {
          const record = routers[plane.router]?.[plane.records]?.get(String(entry?.name).toLowerCase());
          if (!record) { onWarning(`${plane.section} ${entry?.name} has saved contents but no resource; the contents were skipped.`); continue; }
          try {
            const contents = decodeContents(entry.contents);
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
            for (const field of plane.fields) if (contents[field] !== undefined) record[field] = contents[field];
          } catch (error) { onWarning(`${plane.section} ${entry.name} was not loaded: ${error.message}`); }
        }
      }
    },
  };
}
