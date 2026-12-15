import { decodeContents, encodeContents } from '../../core/src/state-codec.mjs';

const planes = [
  { section: 'storage', router: 'storageRouter', records: 'accounts', name: 'accountName', fields: ['containers', 'blobs', 'blobVersions', 'versioningEnabled', 'blobLogging', 'versionClock', 'queues', 'tables'] },
  { section: 'keyVault', router: 'keyVaultRouter', records: 'vaults', name: 'vaultName', fields: ['secrets', 'deletedSecrets', 'keys'] },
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
      return result;
    },
    import(saved) {
      for (const plane of planes) {
        for (const entry of saved?.[plane.section] ?? []) {
          const record = routers[plane.router]?.[plane.records]?.get(String(entry?.name).toLowerCase());
          if (!record) { onWarning(`${plane.section} ${entry?.name} has saved contents but no resource; the contents were skipped.`); continue; }
          try {
            const contents = decodeContents(entry.contents);
            for (const field of plane.fields) if (contents[field] !== undefined) record[field] = contents[field];
          } catch (error) { onWarning(`${plane.section} ${entry.name} was not loaded: ${error.message}`); }
        }
      }
    },
  };
}
