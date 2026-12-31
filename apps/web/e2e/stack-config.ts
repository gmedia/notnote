import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

export const webDir = fileURLToPath(new URL('../', import.meta.url));
export const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
export const initDir = join(repoRoot, 'infra/docker/postgres/init');
export const apiMainJs = join(repoRoot, 'apps/api/dist/main.js');

function portFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`${name} must be an integer from 1 to 65535, got ${raw}`);
  }
  return value;
}

export const pgPort = portFromEnv('E2E_PG_PORT', 55432);
export const apiPort = portFromEnv('E2E_API_PORT', 40174);
export const webPort = portFromEnv('E2E_WEB_PORT', 41732);
export const collabPort = portFromEnv('E2E_COLLAB_PORT', 43177);
export const s3Port = portFromEnv('E2E_S3_PORT', 48333);
export const collabHttpOrigin = `http://127.0.0.1:${collabPort}`;
export const collabWsBaseUrl = `ws://127.0.0.1:${collabPort}/collab`;
export const collabMainJs = join(repoRoot, 'apps/collab/dist/server.js');
export const collabHealthUrl = `${collabHttpOrigin}/health`;

export const pgAdminUrl = `postgresql://notnote:notnote@127.0.0.1:${pgPort}/notnote`;
export const pgAppUrl = `postgresql://notnote_app:notnote_app@127.0.0.1:${pgPort}/notnote`;
export const apiOrigin = `http://127.0.0.1:${apiPort}`;
export const webOrigin = `http://127.0.0.1:${webPort}`;

/** The storage of `infra/docker/compose.yml`. The secret only protects a container of one test run. */
export const s3Env = {
  S3_ENDPOINT: `http://127.0.0.1:${s3Port}`,
  S3_REGION: 'us-east-1',
  S3_BUCKET: 'notnote',
  S3_ACCESS_KEY_ID: 'notnote',
  S3_SECRET_ACCESS_KEY: 'notnote-local-only',
  S3_FORCE_PATH_STYLE: 'true',
} as const;
/** Small, so that a test can go above it. */
export const maxFileBytes = 300_000;

export function mergeEnv(extra: Record<string, string>): Record<string, string> {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
  return { ...inherited, ...extra };
}
