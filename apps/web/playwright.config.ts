import { defineConfig, devices } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import {
  apiMainJs,
  apiOrigin,
  apiPort,
  collabHealthUrl,
  collabMainJs,
  collabPort,
  maxFileBytes,
  mergeEnv,
  pgAdminUrl,
  pgAppUrl,
  repoRoot,
  s3Env,
  webDir,
  webOrigin,
  webPort,
} from './e2e/stack-config.ts';

const commonServer = {
  reuseExistingServer: false,
  timeout: 120_000,
  stderr: 'pipe' as const,
  stdout: 'pipe' as const,
  gracefulShutdown: { signal: 'SIGTERM' as const, timeout: 10_000 },
};

const webServers = [
  {
    ...commonServer,
    name: 'api',
    command: `node "${apiMainJs}"`,
    cwd: repoRoot,
    url: `${apiOrigin}/v1/health`,
    env: mergeEnv({
      API_HOST: '127.0.0.1',
      API_PORT: String(apiPort),
      DATABASE_URL: pgAppUrl,
      DATABASE_ADMIN_URL: pgAdminUrl,
      API_WORKSPACE_IDS: '',
      ...s3Env,
      API_MAX_FILE_BYTES: String(maxFileBytes),
      API_FILE_CLEANUP_SECONDS: '1',
    }),
  },
  {
    ...commonServer,
    name: 'web',
    command: `node node_modules/vite/bin/vite.js preview --host 127.0.0.1 --port ${webPort} --strictPort`,
    cwd: webDir,
    url: webOrigin,
    env: mergeEnv({ API_PROXY_TARGET: apiOrigin }),
  },
  {
    ...commonServer,
    name: 'collab',
    command: `node "${collabMainJs}"`,
    cwd: repoRoot,
    url: collabHealthUrl,
    env: mergeEnv({
      COLLAB_HOST: '127.0.0.1',
      COLLAB_PORT: String(collabPort),
      DATABASE_URL: pgAppUrl,
    }),
  },
];

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.e2e.ts',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  workers: 1,
  retries: 0,
  fullyParallel: false,
  forbidOnly: true,
  reporter: 'list',
  outputDir: 'node_modules/.cache/playwright-e2e-results',
  globalSetup: fileURLToPath(new URL('./e2e/global-setup.ts', import.meta.url)),
  use: {
    baseURL: webOrigin,
    trace: 'off',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
      webServer: webServers,
    },
  ],
});
