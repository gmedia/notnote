import { Pool } from 'pg';
import { applyApiDirectorySetup } from './directory-schema.js';

async function main(): Promise<number> {
  const connectionString = process.env['DATABASE_ADMIN_URL'];
  if (typeof connectionString !== 'string' || connectionString.trim() === '') {
    process.stderr.write('DATABASE_ADMIN_URL must be set to a migration/admin Postgres URL\n');
    return 1;
  }
  const pool = new Pool({ connectionString });
  pool.on('error', () => {
    process.stderr.write('PostgreSQL directory setup pool error\n');
  });
  try {
    await applyApiDirectorySetup(pool);
  } catch {
    process.stderr.write('Failed to apply API routing directory schema\n');
    return 1;
  } finally {
    await pool.end().catch(() => undefined);
  }
  process.stdout.write('API routing directory schema applied\n');
  return 0;
}

process.exitCode = await main();
