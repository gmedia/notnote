import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { collabWsBaseUrl, initDir, pgAdminUrl, pgPort, repoRoot } from './stack-config.ts';

function runPnpmBuild(args: string[]): void {
  execFileSync('pnpm', args, { cwd: repoRoot, stdio: 'inherit', timeout: 180_000 });
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  const runId = randomBytes(4).toString('hex');
  const containerName = `notnote-e2e-${runId}`;
  const previousCollabEnv = process.env.VITE_COLLAB_URL;
  let pool: Pool | undefined;
  let containerStarted = false;
  let cleaned = false;

  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    if (previousCollabEnv === undefined) delete process.env['VITE_COLLAB_URL'];
    else process.env['VITE_COLLAB_URL'] = previousCollabEnv;
    if (pool !== undefined) {
      await pool.end().catch(() => undefined);
      pool = undefined;
    }
    if (containerStarted) {
      try {
        execFileSync('docker', ['rm', '-fv', containerName], {
          stdio: 'pipe',
          timeout: 30_000,
        });
      } catch {
        try {
          execFileSync('docker', ['rm', '-f', containerName], {
            stdio: 'pipe',
            timeout: 30_000,
          });
        } catch {}
      }
      const remaining = execFileSync(
        'docker',
        ['ps', '-a', '--filter', `name=^/${containerName}$`, '--format', '{{.Names}}'],
        { encoding: 'utf8', timeout: 15_000 },
      ).trim();
      if (remaining !== '') {
        throw new Error(`Postgres container was not removed: ${remaining}`);
      }
    }
  };

  try {
    runPnpmBuild(['--filter', '@notnote/api...', 'build']);
    runPnpmBuild(['--filter', '@notnote/collab...', 'build']);
    runPnpmBuild(['--filter', '@notnote/web...', 'build']);
    process.env['VITE_COLLAB_URL'] = collabWsBaseUrl;
    runPnpmBuild(['--filter', '@notnote/web', 'build:vite']);

    execFileSync(
      'docker',
      [
        'run',
        '-d',
        '--rm',
        '--name',
        containerName,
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
      { stdio: 'pipe', timeout: 120_000 },
    );
    containerStarted = true;

    pool = new Pool({ connectionString: pgAdminUrl, max: 2, connectionTimeoutMillis: 2_000 });
    const readyDeadline = Date.now() + 60_000;
    let ready = false;
    let lastReadyError: unknown;
    while (Date.now() < readyDeadline) {
      try {
        const running = execFileSync(
          'docker',
          ['inspect', '-f', '{{.State.Running}}', containerName],
          {
            encoding: 'utf8',
            timeout: 5_000,
          },
        ).trim();
        if (running !== 'true') {
          throw new Error(`Postgres container is not running (State.Running=${running})`);
        }
        execFileSync(
          'docker',
          ['exec', containerName, 'pg_isready', '-U', 'notnote', '-d', 'notnote'],
          {
            stdio: 'pipe',
            timeout: 5_000,
          },
        );
        const roleCheck = await pool.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [
          'notnote_app',
        ]);
        if (roleCheck.rows.length === 1) {
          ready = true;
          break;
        }
      } catch (error) {
        lastReadyError = error;
      }
      await delay(250);
    }
    if (!ready) {
      let logs = '';
      try {
        logs = execFileSync('docker', ['logs', '--tail', '40', containerName], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 10_000,
        });
      } catch (logError) {
        logs = `Unable to read container logs: ${String(logError)}`;
      }
      throw new Error(`Postgres did not become ready in 60s: ${String(lastReadyError)}\n${logs}`);
    }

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
