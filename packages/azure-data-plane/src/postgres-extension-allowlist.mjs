// Azure Database for PostgreSQL Flexible Server only lets CREATE/ALTER/DROP EXTENSION through when the
// extension is listed in the `azure.extensions` server parameter. Locally an event trigger enforces the
// same allowlist inside each physical database, reading it from a table users cannot write.

/** Normalizes an `azure.extensions` value ("VECTOR,PG_TRGM") to lower-case extension names. */
export function parseAzureExtensions(value) {
  return [...new Set(String(value ?? '').split(',').map(item => item.trim().toLowerCase()).filter(item => /^[a-z0-9_]+$/.test(item)))];
}

const installSql = `
CREATE SCHEMA IF NOT EXISTS globalstack_azure;
REVOKE ALL ON SCHEMA globalstack_azure FROM PUBLIC;
CREATE TABLE IF NOT EXISTS globalstack_azure.allowed_extensions (name TEXT PRIMARY KEY);
REVOKE ALL ON globalstack_azure.allowed_extensions FROM PUBLIC;
CREATE OR REPLACE FUNCTION globalstack_azure.enforce_extension_allowlist() RETURNS event_trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  command record;
BEGIN
  FOR command IN SELECT * FROM pg_event_trigger_ddl_commands() WHERE object_type = 'extension' LOOP
    IF NOT EXISTS (SELECT 1 FROM globalstack_azure.allowed_extensions WHERE name = lower(command.object_identity)) THEN
      RAISE EXCEPTION 'extension "%" is not allow-listed for "azure_pg_admin" users in Azure Database for PostgreSQL', command.object_identity
        USING ERRCODE = '0A000', HINT = 'to see the full allow list of extensions, please run: "show azure.extensions;"';
    END IF;
  END LOOP;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_event_trigger WHERE evtname = 'globalstack_azure_extension_allowlist') THEN
    CREATE EVENT TRIGGER globalstack_azure_extension_allowlist ON ddl_command_end
      WHEN TAG IN ('CREATE EXTENSION', 'ALTER EXTENSION')
      EXECUTE FUNCTION globalstack_azure.enforce_extension_allowlist();
  END IF;
END $$;`;

const quoteIdentifier = name => `"${String(name).replaceAll('"', '""')}"`;

/**
 * Installs or updates the allowlist in the database `client` is connected to (as the backend superuser).
 * `SHOW azure.extensions` reflects the value for new sessions, as after an Azure parameter change.
 */
export async function applyExtensionAllowlist(client, value) {
  const names = parseAzureExtensions(value);
  await client.query(installSql);
  await client.query('BEGIN');
  try {
    await client.query('DELETE FROM globalstack_azure.allowed_extensions');
    if (names.length) await client.query('INSERT INTO globalstack_azure.allowed_extensions(name) SELECT unnest($1::text[])', [names]);
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  const { rows } = await client.query('SELECT current_database() AS name');
  const setting = names.map(name => name.toUpperCase()).join(',');
  await client.query(`ALTER DATABASE ${quoteIdentifier(rows[0].name)} SET azure.extensions = ${setting ? `'${setting}'` : "''"}`);
  return names;
}
