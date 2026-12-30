import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { Pool } from 'pg';
import { applyMigrations } from '@notnote/db-engine';
import { build as viteBuild, preview as vitePreview } from 'vite';
import type { PreviewServer } from 'vite';
import { createHttpApiClient } from '../dist/api.js';

const webDir = fileURLToPath(new URL('../', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const initDir = join(repoRoot, 'infra/docker/postgres/init');
const apiMainJs = join(repoRoot, 'apps/api/dist/main.js');
const viteConfigPath = join(webDir, 'vite.config.ts');

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function freePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen({ port: 0, host: '127.0.0.1' }, () => {
      const address = server.address();
      if (address === null || typeof address !== 'object') {
        server.close();
        reject(new Error('Failed to allocate a loopback port'));
        return;
      }
      const port = address.port;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function expectRecord(value: unknown): Record<string, unknown> {
  assert.ok(isRecord(value), 'Expected an object response body');
  return value;
}

function expectArray(value: unknown): unknown[] {
  assert.ok(Array.isArray(value), 'Expected an array response body');
  return value;
}

function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  assert.equal(typeof value, 'string', `Expected string field ${key}`);
  return value as string;
}

function errorCode(body: unknown): string | undefined {
  if (!isRecord(body) || !isRecord(body['error'])) return undefined;
  const code = body['error']['code'];
  return typeof code === 'string' ? code : undefined;
}

interface ApiResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  readonly json: unknown;
}

async function httpRequest(
  baseUrl: string,
  subject: string | null,
  method: string,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<ApiResponse> {
  const headers: Record<string, string> = { ...extraHeaders };
  if (subject !== null) headers['authorization'] = `Bearer stub:${subject}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let json: unknown;
  try {
    json = text === '' ? undefined : JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: response.status, headers: response.headers, text, json };
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const onExit = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      resolve(false);
    }, timeoutMs);
    child.once('exit', onExit);
  });
}

test(
  'web shell runs against real Postgres, API, and Vite preview bundle',
  { timeout: 180_000 },
  async (t: TestContext) => {
    const runId = randomBytes(4).toString('hex');
    const containerName = `notnote-web-it-${runId}`;
    let adminPool: Pool | undefined;
    let apiChild: ChildProcess | undefined;
    let previewServer: PreviewServer | undefined;

    try {
      const apiPort = await freePort();
      let webPort = await freePort();
      while (webPort === apiPort) webPort = await freePort();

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
          '127.0.0.1::5432',
          '-v',
          `${initDir}:/docker-entrypoint-initdb.d:ro`,
          'postgres:18.7-trixie',
        ],
        { stdio: 'pipe', timeout: 120_000 },
      );

      const portOutput = execFileSync('docker', ['port', containerName, '5432/tcp'], {
        encoding: 'utf8',
      });
      const firstMapping = portOutput
        .split('\n')
        .map((line) => line.trim())
        .find((line) => line.length > 0);
      assert.ok(firstMapping, 'docker port returned a mapping');
      const pgPort = Number(firstMapping.slice(firstMapping.lastIndexOf(':') + 1));
      assert.ok(Number.isInteger(pgPort) && pgPort > 0 && pgPort <= 65535);

      const adminUrl = `postgresql://notnote:notnote@127.0.0.1:${pgPort}/notnote`;
      const appUrl = `postgresql://notnote_app:notnote_app@127.0.0.1:${pgPort}/notnote`;
      adminPool = new Pool({ connectionString: adminUrl, max: 4, connectionTimeoutMillis: 2_000 });

      const readyDeadline = Date.now() + 60_000;
      let ready = false;
      let lastReadyError: unknown;
      while (Date.now() < readyDeadline) {
        try {
          execFileSync(
            'docker',
            ['exec', containerName, 'pg_isready', '-U', 'notnote', '-d', 'notnote'],
            {
              stdio: 'pipe',
              timeout: 5_000,
            },
          );
          const running = execFileSync(
            'docker',
            ['inspect', '-f', '{{.State.Running}}', containerName],
            { encoding: 'utf8' },
          ).trim();
          assert.equal(running, 'true', 'Postgres container exited unexpectedly');
          const roleCheck = await adminPool.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [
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
        const logs = execFileSync('docker', ['logs', '--tail', '40', containerName], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        throw new Error(`Postgres never became ready: ${String(lastReadyError)}\n${logs}`);
      }

      const applied = await applyMigrations(adminPool);
      assert.ok(applied.includes('0001'));
      assert.ok(applied.length >= 1);
      assert.deepEqual(await applyMigrations(adminPool), []);
      t.diagnostic(`Applied migrations on isolated Postgres container: ${applied.join(', ')}`);

      const apiOrigin = `http://127.0.0.1:${apiPort}`;
      const webOrigin = `http://127.0.0.1:${webPort}`;
      let apiStdout = '';
      let apiStderr = '';
      apiChild = spawn(process.execPath, [apiMainJs], {
        cwd: repoRoot,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          API_HOST: '127.0.0.1',
          API_PORT: String(apiPort),
          DATABASE_URL: appUrl,
          DATABASE_ADMIN_URL: adminUrl,
          API_CORS_ORIGIN: webOrigin,
          API_WORKSPACE_IDS: '',
        },
      });
      apiChild.stdout?.on('data', (chunk: Buffer) => {
        apiStdout = (apiStdout + chunk.toString('utf8')).slice(-4000);
      });
      apiChild.stderr?.on('data', (chunk: Buffer) => {
        apiStderr = (apiStderr + chunk.toString('utf8')).slice(-4000);
      });

      const healthDeadline = Date.now() + 30_000;
      let healthy = false;
      while (Date.now() < healthDeadline) {
        if (apiChild.exitCode !== null || apiChild.signalCode !== null) {
          throw new Error(`API exited early (${apiChild.exitCode})\n${apiStdout}\n${apiStderr}`);
        }
        try {
          const health = await fetch(`${apiOrigin}/v1/health`);
          if (health.status === 200) {
            healthy = true;
            break;
          }
        } catch {}
        await delay(150);
      }
      assert.ok(healthy, `API health check timed out\n${apiStdout}\n${apiStderr}`);

      await viteBuild({ root: webDir, configFile: viteConfigPath, logLevel: 'warn' });
      previewServer = await vitePreview({
        root: webDir,
        configFile: viteConfigPath,
        logLevel: 'warn',
        preview: {
          host: '127.0.0.1',
          port: webPort,
          strictPort: true,
          proxy: { '/v1': { target: apiOrigin, changeOrigin: true } },
        },
      });
      t.diagnostic(
        `API and Vite preview ready (Postgres ${pgPort}, API ${apiPort}, Web ${webPort})`,
      );

      const ownerSubject = `it-owner-${runId}`;

      const unauth = await httpRequest(webOrigin, null, 'GET', '/v1/workspaces');
      assert.equal(unauth.status, 401);
      assert.equal(errorCode(unauth.json), 'invalid_token');
      const initialList = await httpRequest(webOrigin, ownerSubject, 'GET', '/v1/workspaces');
      assert.equal(initialList.status, 200);
      assert.deepEqual(initialList.json, []);
      t.diagnostic('1. Auth 401 and empty owner list verified through Vite proxy');

      const indexResponse = await fetch(`${webOrigin}/`);
      assert.equal(indexResponse.status, 200);
      const indexHtml = await indexResponse.text();
      assert.ok(indexHtml.includes('id="root"'));
      const scriptMatch = /<script[^>]*src="([^"]+)"/.exec(indexHtml);
      assert.ok(scriptMatch?.[1], 'index.html references a module script');
      const assetResponse = await fetch(new URL(scriptMatch[1], webOrigin));
      assert.equal(assetResponse.status, 200);
      assert.ok((assetResponse.headers.get('content-type') ?? '').includes('javascript'));
      const assetJs = await assetResponse.text();
      assert.ok(assetJs.length > 5000);
      assert.ok(assetJs.includes('/v1/workspaces'));
      t.diagnostic('2. Built SPA HTML and JS bundle served and verified');

      const w1Res = await httpRequest(webOrigin, ownerSubject, 'POST', '/v1/workspaces', {
        name: 'Workspace One',
        slug: `w1-${runId}`,
      });
      assert.equal(w1Res.status, 201);
      const w2Res = await httpRequest(webOrigin, ownerSubject, 'POST', '/v1/workspaces', {
        name: 'Workspace Two',
        slug: `w2-${runId}`,
      });
      assert.equal(w2Res.status, 201);
      const w1Id = stringField(expectRecord(w1Res.json), 'id');
      const w2Id = stringField(expectRecord(w2Res.json), 'id');
      const workspacesAfter = await httpRequest(webOrigin, ownerSubject, 'GET', '/v1/workspaces');
      const workspaceIds = expectArray(workspacesAfter.json).map((w) =>
        stringField(expectRecord(w), 'id'),
      );
      assert.equal(workspaceIds.length, 2);
      assert.ok(workspaceIds.includes(w1Id) && workspaceIds.includes(w2Id));
      const duplicateSlug = await httpRequest(webOrigin, ownerSubject, 'POST', '/v1/workspaces', {
        name: 'Duplicate',
        slug: `w1-${runId}`,
      });
      assert.equal(duplicateSlug.status, 409);
      assert.equal(errorCode(duplicateSlug.json), 'workspace_slug_conflict');
      t.diagnostic('3. Workspace creation, listing, and duplicate slug 409 verified');

      const emptyW1 = await httpRequest(
        webOrigin,
        ownerSubject,
        'GET',
        `/v1/workspaces/${w1Id}/pages`,
      );
      assert.equal(emptyW1.status, 200);
      assert.deepEqual(emptyW1.json, []);

      const createPageHttp = async (title: string, parentId: string | null) => {
        const response = await httpRequest(
          webOrigin,
          ownerSubject,
          'POST',
          `/v1/workspaces/${w1Id}/pages`,
          { title, parentId },
        );
        assert.equal(response.status, 201);
        return expectRecord(response.json);
      };
      const p1 = await createPageHttp('Root Alpha', null);
      const p1Id = stringField(p1, 'id');
      const p2 = await createPageHttp('Child Beta', p1Id);
      const p2Id = stringField(p2, 'id');
      const p3 = await createPageHttp('Second Root', null);
      const p3Id = stringField(p3, 'id');

      const listW1Pages = async (): Promise<Record<string, unknown>[]> => {
        const response = await httpRequest(
          webOrigin,
          ownerSubject,
          'GET',
          `/v1/workspaces/${w1Id}/pages`,
        );
        assert.equal(response.status, 200);
        return expectArray(response.json).map(expectRecord);
      };
      const pagesThree = await listW1Pages();
      assert.equal(pagesThree.length, 3);
      for (const item of pagesThree) {
        assert.deepEqual(Object.keys(item).sort(), [
          'cover',
          'icon',
          'id',
          'kind',
          'parentId',
          'title',
        ]);
        assert.equal(item['kind'], 'page');
      }
      assert.equal(pagesThree.find((item) => item['id'] === p2Id)?.['parentId'], p1Id);
      t.diagnostic('4. Page create and list shapes persisted in Postgres');

      const renameRes = await httpRequest(webOrigin, ownerSubject, 'PATCH', `/v1/pages/${p2Id}`, {
        title: 'Child Beta Renamed',
      });
      assert.equal(renameRes.status, 200);
      assert.equal(stringField(expectRecord(renameRes.json), 'title'), 'Child Beta Renamed');
      let fresh = await listW1Pages();
      assert.equal(fresh.find((p) => p['id'] === p2Id)?.['title'], 'Child Beta Renamed');
      assert.equal(fresh.find((p) => p['id'] === p2Id)?.['parentId'], p1Id);

      const blankTitle = await httpRequest(webOrigin, ownerSubject, 'PATCH', `/v1/pages/${p3Id}`, {
        title: '',
      });
      assert.equal(blankTitle.status, 200);
      assert.equal(expectRecord(blankTitle.json)['title'], '');
      const restoreTitle = await httpRequest(
        webOrigin,
        ownerSubject,
        'PATCH',
        `/v1/pages/${p3Id}`,
        {
          title: 'Second Root',
        },
      );
      assert.equal(restoreTitle.status, 200);
      t.diagnostic('5. Page rename (including empty title round-trip) persisted');

      const moveToP3 = await httpRequest(webOrigin, ownerSubject, 'PATCH', `/v1/pages/${p2Id}`, {
        parentId: p3Id,
      });
      assert.equal(moveToP3.status, 200);
      assert.equal(expectRecord(moveToP3.json)['parentId'], p3Id);
      assert.equal((await listW1Pages()).find((p) => p['id'] === p2Id)?.['parentId'], p3Id);
      const moveToRoot = await httpRequest(webOrigin, ownerSubject, 'PATCH', `/v1/pages/${p2Id}`, {
        parentId: null,
      });
      assert.equal(moveToRoot.status, 200);
      assert.equal(expectRecord(moveToRoot.json)['parentId'], null);
      assert.equal((await listW1Pages()).find((p) => p['id'] === p2Id)?.['parentId'], null);
      const moveBack = await httpRequest(webOrigin, ownerSubject, 'PATCH', `/v1/pages/${p2Id}`, {
        parentId: p1Id,
      });
      assert.equal(moveBack.status, 200);
      assert.equal(expectRecord(moveBack.json)['parentId'], p1Id);
      t.diagnostic('6. Page move to another parent, root, and back persisted');

      const cycleMove = await httpRequest(webOrigin, ownerSubject, 'PATCH', `/v1/pages/${p1Id}`, {
        parentId: p2Id,
      });
      assert.equal(cycleMove.status, 409);
      assert.equal(errorCode(cycleMove.json), 'page_cycle');
      fresh = await listW1Pages();
      assert.equal(fresh.find((p) => p['id'] === p1Id)?.['parentId'], null);

      const invalidParent = await httpRequest(
        webOrigin,
        ownerSubject,
        'PATCH',
        `/v1/pages/${p2Id}`,
        {
          parentId: randomUUID(),
        },
      );
      assert.equal(invalidParent.status, 400);
      assert.equal(errorCode(invalidParent.json), 'invalid_parent');

      const w2Page = await httpRequest(
        webOrigin,
        ownerSubject,
        'POST',
        `/v1/workspaces/${w2Id}/pages`,
        { title: 'W2 Secret Marker', parentId: null },
      );
      assert.equal(w2Page.status, 201);
      const w1Text = await httpRequest(
        webOrigin,
        ownerSubject,
        'GET',
        `/v1/workspaces/${w1Id}/pages`,
      );
      assert.ok(!w1Text.text.includes('W2 Secret Marker'));

      const outsiderSubject = `it-outsider-${runId}`;
      const outsiderPages = await httpRequest(
        webOrigin,
        outsiderSubject,
        'GET',
        `/v1/workspaces/${w1Id}/pages`,
      );
      assert.equal(outsiderPages.status, 404);
      assert.equal(errorCode(outsiderPages.json), 'workspace_not_found');
      const outsiderList = await httpRequest(webOrigin, outsiderSubject, 'GET', '/v1/workspaces');
      assert.equal(outsiderList.status, 200);
      assert.deepEqual(outsiderList.json, []);
      t.diagnostic(
        '7. Cycle 409, invalid parent 400, cross-workspace and outsider isolation verified',
      );

      const directGet = await fetch(`${apiOrigin}/v1/workspaces`, {
        headers: {
          Origin: webOrigin,
          Authorization: `Bearer stub:${ownerSubject}`,
        },
      });
      assert.equal(directGet.status, 200);
      assert.equal(directGet.headers.get('access-control-allow-origin'), webOrigin);
      const preflight = await fetch(`${apiOrigin}/v1/pages/${p2Id}`, {
        method: 'OPTIONS',
        headers: {
          Origin: webOrigin,
          'Access-Control-Request-Method': 'PATCH',
          'Access-Control-Request-Headers': 'authorization,content-type',
        },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get('access-control-allow-methods'), 'PATCH, DELETE');
      const allowHeaders = preflight.headers.get('access-control-allow-headers') ?? '';
      assert.ok(allowHeaders.includes('authorization'));
      assert.ok(allowHeaders.includes('content-type'));
      t.diagnostic('8. Direct API CORS origin and preflight headers verified');

      const directClient = createHttpApiClient({ baseUrl: apiOrigin, subject: ownerSubject });
      const clientWorkspaces = await directClient.listWorkspaces();
      assert.equal(clientWorkspaces.length, 2);
      const viaClient = await directClient.createPage(w1Id, {
        title: 'Via SDK-less client',
        parentId: null,
      });
      const renamedClient = await directClient.renamePage(viaClient.id, 'Via client renamed');
      assert.equal(renamedClient.title, 'Via client renamed');
      const movedClient = await directClient.movePage(viaClient.id, p1Id);
      assert.equal(movedClient.parentId, p1Id);
      const clientPages = await directClient.listPages(w1Id);
      assert.equal(clientPages.length, 4);
      assert.equal(clientPages.find((p) => p.id === viaClient.id)?.title, 'Via client renamed');
      assert.equal(clientPages.find((p) => p.id === viaClient.id)?.parentId, p1Id);
      t.diagnostic('9. Built web API client round-trip against real API verified');
    } finally {
      const cleanupErrors: string[] = [];

      if (previewServer !== undefined) {
        try {
          const server = previewServer.httpServer;
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              previewServer.close(),
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, 5_000);
              }),
            ]);
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
        } catch (error) {
          cleanupErrors.push(`preview close: ${String(error)}`);
        }
      }

      if (apiChild !== undefined && apiChild.exitCode === null && apiChild.signalCode === null) {
        try {
          apiChild.kill('SIGTERM');
          const exited = await waitForExit(apiChild, 10_000);
          if (!exited) {
            apiChild.kill('SIGKILL');
            await waitForExit(apiChild, 5_000);
          }
        } catch (error) {
          cleanupErrors.push(`api stop: ${String(error)}`);
        }
      }

      if (adminPool !== undefined) {
        try {
          await adminPool.end();
        } catch (error) {
          cleanupErrors.push(`pool end: ${String(error)}`);
        }
      }

      try {
        execFileSync('docker', ['rm', '-fv', containerName], { stdio: 'pipe', timeout: 30_000 });
      } catch {
        try {
          execFileSync('docker', ['rm', '-f', containerName], { stdio: 'pipe', timeout: 30_000 });
        } catch {}
      }
      try {
        const remaining = execFileSync(
          'docker',
          ['ps', '-a', '--filter', `name=^/${containerName}$`, '--format', '{{.Names}}'],
          { encoding: 'utf8' },
        ).trim();
        if (remaining !== '') cleanupErrors.push(`container still present: ${remaining}`);
      } catch (error) {
        cleanupErrors.push(`container check: ${String(error)}`);
      }

      assert.deepEqual(cleanupErrors, [], 'Cleanup completed without errors');
    }
  },
);
