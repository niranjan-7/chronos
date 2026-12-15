/**
 * Applies Row-Level Security and provisions the restricted runtime role.
 *
 *   OWNER_DATABASE_URL (or DATABASE_URL)  connection of the schema owner / a role that can CREATE ROLE
 *   APP_DB_PASSWORD                       password for the runtime role (required)
 *   APP_DB_ROLE                           runtime role name (default: chronos_app)
 *
 * Idempotent. After running, point the API's DATABASE_URL at the runtime role and set RLS_ENABLED=true.
 */
import 'dotenv/config';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';

export async function applyRls(ownerUrl: string, appRole: string, appPassword: string): Promise<void> {
  if (!/^[a-z_][a-z0-9_]*$/.test(appRole)) throw new Error(`Invalid role name '${appRole}'`);
  const url = new URL(ownerUrl);
  const dbName = decodeURIComponent(url.pathname.slice(1));
  url.search = '';
  const client = new Client({ connectionString: url.toString() });
  await client.connect();
  try {
    await client.query(readFileSync(join(__dirname, '..', 'prisma', 'rls.sql'), 'utf8'));

    // Role: login, no superuser / bypassrls / ownership. The password is an escaped SQL literal that
    // format(%L) re-quotes; the DO body uses a $role$ tag so passwords containing $$ are safe.
    const pw = `'${appPassword.replace(/'/g, "''")}'`;
    await client.query(
      `DO $role$ BEGIN
         IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${appRole}') THEN
           EXECUTE format('CREATE ROLE %I LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD %L', '${appRole}', ${pw});
         ELSE
           EXECUTE format('ALTER ROLE %I LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD %L', '${appRole}', ${pw});
         END IF;
       END $role$;`,
    );
    await client.query(`GRANT CONNECT ON DATABASE "${dbName}" TO ${appRole}`);
    await client.query(`GRANT USAGE ON SCHEMA public TO ${appRole}`);
    await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${appRole}`);
    await client.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${appRole}`);
    await client.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO ${appRole}`);
    // Tables created by later `prisma db push` / migrations as the owner are covered automatically.
    await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${appRole}`);
    await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${appRole}`);
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  const ownerUrl = process.env.OWNER_DATABASE_URL || process.env.DATABASE_URL;
  const pw = process.env.APP_DB_PASSWORD;
  if (!ownerUrl) throw new Error('OWNER_DATABASE_URL or DATABASE_URL is required');
  if (!pw) throw new Error('APP_DB_PASSWORD is required');
  applyRls(ownerUrl, process.env.APP_DB_ROLE || 'chronos_app', pw)
    .then(() => console.log('RLS policies and runtime role applied.'))
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}
