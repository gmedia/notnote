import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import {
  collabWsBaseUrl,
  initDir,
  pgAdminUrl,
  pgPort,
  repoRoot,
  s3Env,
  s3Port,
} from './stack-config.ts';

/** The tests look into the storage through this container. */
export const STORAGE_CONTAINER_VARIABLE = 'E2E_STORAGE_CONTAINER';

function runPnpmBuild(args: string[]): void {
  execFileSync('pnpm', args, { cwd: repoRoot, stdio: 'inherit', timeout: 180_000 });
}

function docker(args: string[], timeout: number): string {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: 'pipe', timeout }).trim();
}

function removeContainer(name: string): void {
  try {
    docker(['rm', '-fv', name], 30_000);
  } catch {
    try {
      docker(['rm', '-f', name], 30_000);
    } catch {}
  }
  const filter = `name=^/${name}$`;
  const remaining = docker(['ps', '-a', '--filter', filter, '--format', '{{.Names}}'], 15_000);
  if (remaining !== '') throw new Error(`Container was not removed: ${remaining}`);
}

async function waitUntilReady(name: string, isReady: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 60_000;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const running = docker(['inspect', '-f', '{{.State.Running}}', name], 5_000);
      if (running !== 'true') throw new Error(`State.Running=${running}`);
      if (await isReady()) return;
    } catch (error) {
      lastError = error;
    }
    await delay(250);
  }
  let logs = '';
  try {
    logs = execFileSync('docker', ['logs', '--tail', '40', name], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10_000,
    });
  } catch (logError) {
    logs = `Unable to read container logs: ${String(logError)}`;
  }
  throw new Error(`${name} did not become ready in 60s: ${String(lastError)}\n${logs}`);
}

/** The same server and options as `storage` in `infra/docker/compose.yml`. */
function startStorage(name: string): void {
  docker(
    [
      'run',
      '-d',
      '--rm',
      '--name',
      name,
      '-e',
      `AWS_ACCESS_KEY_ID=${s3Env.S3_ACCESS_KEY_ID}`,
      '-e',
      `AWS_SECRET_ACCESS_KEY=${s3Env.S3_SECRET_ACCESS_KEY}`,
      '-e',
      `S3_BUCKET=${s3Env.S3_BUCKET}`,
      '-p',
      `127.0.0.1:${s3Port}:8333`,
      'chrislusf/seaweedfs:4.58',
      'mini',
      '-dir=/data',
      '-ip=127.0.0.1',
      '-ip.bind=0.0.0.0',
      '-admin.ui=false',
      '-admin.allowInsecureBind=false',
      '-webdav=false',
      '-s3.port.iceberg=0',
      '-s3.port.lance=0',
      '-master.telemetry=false',
    ],
    180_000,
  );
}

/** Asks the storage from inside its container. Fails unless the answer is a success. */
export function askStorage(name: string, query = ''): string {
  const user = `${s3Env.S3_ACCESS_KEY_ID}:${s3Env.S3_SECRET_ACCESS_KEY}`;
  const url = `http://127.0.0.1:8333/${s3Env.S3_BUCKET}${query}`;
  const signature = ['--aws-sigv4', `aws:amz:${s3Env.S3_REGION}:s3`, '--user', user];
  return docker(['exec', name, 'curl', '-fsS', ...signature, url], 10_000);
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  const runId = randomBytes(4).toString('hex');
  const postgres = `notnote-e2e-${runId}`;
  const storage = `notnote-e2e-storage-${runId}`;
  const previousCollabEnv = process.env.VITE_COLLAB_URL;
  let pool: Pool | undefined;
  const started: string[] = [];
  let cleaned = false;

  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    if (previousCollabEnv === undefined) delete process.env['VITE_COLLAB_URL'];
    else process.env['VITE_COLLAB_URL'] = previousCollabEnv;
    delete process.env[STORAGE_CONTAINER_VARIABLE];
    if (pool !== undefined) {
      await pool.end().catch(() => undefined);
      pool = undefined;
    }
    const failures: unknown[] = [];
    for (const name of started) {
      try {
        removeContainer(name);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw new Error(failures.map(String).join('\n'));
  };

  try {
    runPnpmBuild(['--filter', '@notnote/api...', 'build']);
    runPnpmBuild(['--filter', '@notnote/collab...', 'build']);
    runPnpmBuild(['--filter', '@notnote/web...', 'build']);
    process.env['VITE_COLLAB_URL'] = collabWsBaseUrl;
    runPnpmBuild(['--filter', '@notnote/web', 'build:vite']);

    docker(
      [
        'run',
        '-d',
        '--rm',
        '--name',
        postgres,
        '-e',
        'POSTGRES_USER=notnote',
        '-e',
        'POSTGRES_PASSWORD=notnote',
        '-e',
        'POSTGRES_DB=notnote',
        '-p',
        `127.0.0.1:${pgPort}:5432`,
        '-v',
        `${initDir}:/docker-entrypoint-initdb.d:ro`,
        'postgres:18.7-trixie',
      ],
      120_000,
    );
    started.push(postgres);
    startStorage(storage);
    started.push(storage);
    process.env[STORAGE_CONTAINER_VARIABLE] = storage;

    const database = new Pool({
      connectionString: pgAdminUrl,
      max: 2,
      connectionTimeoutMillis: 2_000,
    });
    pool = database;
    await waitUntilReady(postgres, async () => {
      docker(['exec', postgres, 'pg_isready', '-U', 'notnote', '-d', 'notnote'], 5_000);
      const role = await database.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [
        'notnote_app',
      ]);
      return role.rows.length === 1;
    });
    await waitUntilReady(storage, async () => {
      askStorage(storage);
      return true;
    });

    const { applyMigrations } = await import('@notnote/db-engine');
    const applied = await applyMigrations(pool);
    if (applied.length === 0) {
      throw new Error('Expected applyMigrations to apply migrations on a fresh database');
    }

    return cleanup;
  } catch (error) {
    await cleanup().catch(() => undefined);
    throw error;
  }
}
