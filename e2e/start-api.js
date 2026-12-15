/**
 * Starts the API for the Playwright run against a freshly created, throwaway database.
 *
 *   DATABASE_URL / E2E_DB_ADMIN_URL  superuser connection used to (re)create the e2e database
 *   E2E_DB_NAME                      database to recreate (default chronos_e2e; must contain "e2e")
 *
 * The database is dropped and recreated, then the schema is pushed and the demo tenants are seeded, so every
 * run starts from the same known state. The name guard below makes it impossible to point this at a real database.
 */
require('dotenv').config();
const { Client } = require('pg');
const { execSync, spawn } = require('child_process');

async function prepareDatabase() {
  const adminUrl = process.env.E2E_DB_ADMIN_URL || process.env.DATABASE_URL;
  if (!adminUrl) throw new Error('Set DATABASE_URL (or E2E_DB_ADMIN_URL) to a Postgres superuser connection.');

  const dbName = process.env.E2E_DB_NAME || 'chronos_e2e';
  if (!/e2e/i.test(dbName) || !/^[A-Za-z0-9_]+$/.test(dbName)) {
    throw new Error(`Refusing to recreate database '${dbName}': the name must contain "e2e".`);
  }

  const admin = new URL(adminUrl);
  admin.pathname = '/postgres';
  admin.search = '';
  const client = new Client({ connectionString: admin.toString() });
  await client.connect();
  try {
    await client.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await client.query(`CREATE DATABASE ${dbName}`);
  } finally {
    await client.end();
  }

  const target = new URL(adminUrl);
  target.pathname = `/${dbName}`;
  target.search = '?schema=public';
  const env = { ...process.env, DATABASE_URL: target.toString() };
  execSync('npx prisma db push --skip-generate', { stdio: 'inherit', env });
  execSync('npx ts-node prisma/seed.ts', { stdio: 'inherit', env });
  return env;
}

prepareDatabase()
  .then((env) => {
    const child = spawn(process.execPath, ['dist-e2e/src/main.js'], { stdio: 'inherit', env });
    const stop = () => child.kill();
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    process.on('exit', stop);
    child.on('exit', (code) => process.exit(code ?? 0));
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
