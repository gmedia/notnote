import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import type { ClientRequest, IncomingMessage, Server } from 'node:http';
import { NotNoteError } from '@notnote/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInMemoryWorkspacePageStore } from '../src/in-memory-store';
import {
  UPLOAD_LIMIT_MS,
  createPageFiles,
  fileNotFound,
  type PageFileDto,
  type PageFilesStore,
} from '../src/page-files';
import { assertPageUpdateAccess } from '../src/page-grants';
import type { WorkspacePageStore } from '../src/repository';
import { createS3Storage } from '../src/s3-storage';
import { createApiServer, readFileSettings, runServer } from '../src/server';
import { startFakeS3, type FakeS3 } from './fake-s3';
import {
  codeOf,
  createFileCall,
  jsonOf,
  makePages,
  runFileCases,
  type FileStory,
  type PageFixture,
} from './file-cases';

const servers: Server[] = [];
const fakes: FakeS3[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  for (const fake of fakes.splice(0)) await fake.close();
});

/** Records in memory with the real rules for pages. Postgres has its own tests with the same story. */
function memoryRecords(pages: WorkspacePageStore) {
  const records = new Map<string, PageFileDto | null>();
  const check = async (
    { userId, workspaceId, pageId }: Parameters<PageFilesStore['find']>[0],
    action: 'append' | 'replay',
  ): Promise<void> => {
    const level = await pages.pageAccessLevel?.(userId, workspaceId, pageId);
    assertPageUpdateAccess(level ?? 'none', action);
  };
  const names = new Map<string, string>();
  const found = (pageId: string, fileId: string): PageFileDto => {
    const file = records.get(fileId);
    if (file?.pageId !== pageId) throw fileNotFound();
    return file;
  };
  const store: PageFilesStore = {
    async begin(target, name) {
      await check(target, 'append');
      const id = randomUUID();
      records.set(id, null);
      names.set(id, name);
      return id;
    },
    async finish(target, id, content) {
      await check(target, 'append');
      const createdAt = new Date().toISOString();
      const file = { id, pageId: target.pageId, name: names.get(id) ?? '', createdAt, ...content };
      records.set(id, file);
      return file;
    },
    async discard(_target, id) {
      records.delete(id);
    },
    async find(target, id) {
      await check(target, 'replay');
      return found(target.pageId, id);
    },
    async remove(target, id) {
      await check(target, 'append');
      found(target.pageId, id);
      records.delete(id);
    },
  };
  return { store, records };
}

async function listen(server: Server): Promise<string> {
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected a TCP address');
  return `http://127.0.0.1:${address.port}`;
}

async function start(maxBytes = 200_000): Promise<FileStory & { errors: unknown[] }> {
  const users = { owner: randomUUID(), member: randomUUID(), outsider: randomUUID() };
  const pages = createInMemoryWorkspacePageStore({ knownUserIds: Object.values(users) });
  const fake = await startFakeS3();
  fakes.push(fake);
  const errors: unknown[] = [];
  const { store, records } = memoryRecords(pages);
  const files = createPageFiles({
    store,
    storage: createS3Storage(fake.settings),
    maxBytes,
    onStorageError: (error) => errors.push(error),
  });
  const origin = await listen(createApiServer({ store: pages, files }));
  return {
    call: createFileCall(origin),
    origin,
    fake,
    users,
    maxBytes,
    errors,
    countRecords: async () => records.size,
    equal: (actual, expected, label) => expect(actual, label).toEqual(expected),
  };
}

describe('page files over HTTP', () => {
  it('tells the shared story', async () => {
    const story = await start();
    await runFileCases(story);
    // Only the storage that failed is reported, not the client that left.
    expect(story.errors.map(String)).toEqual([
      'Error: The file storage answered PUT with status 500',
    ]);
  });

  it('gives a browser on another origin the same answers', async () => {
    const corsOrigin = 'https://notes.example';
    const origin = await listen(createApiServer({ corsOrigin }));
    const path = `/v1/workspaces/${randomUUID()}/pages/${randomUUID()}/files`;
    const response = await fetch(`${origin}${path}`, {
      method: 'OPTIONS',
      headers: { origin: corsOrigin, 'access-control-request-method': 'POST' },
    });
    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-methods')).toBe('POST');
  });

  it('has no file when the access ends during the upload', async () => {
    const story = await start();
    const { ws, page, filesOf } = await makePages(story);
    const { owner, member } = story.users;
    story.fake.onRequest = async (method) => {
      if (method !== 'PUT') return undefined;
      const grant = `/v1/workspaces/${ws}/pages/${page}/grants/${member}`;
      await story.call(owner, 'PUT', grant, { body: '{"level":"read"}' });
      return undefined;
    };
    const answer = await story.call(member, 'POST', `${filesOf(page)}?name=a`, { body: 'late' });
    expect(codeOf(answer)).toBe('403 forbidden');
    expect([await story.countRecords(), story.fake.objects.size]).toEqual([0, 0]);
  });

  it('keeps the first error when the clean-up fails too', async () => {
    const story = await start();
    const { page, filesOf } = await makePages(story);
    story.fake.onRequest = () => 500;
    const answer = await story.call(story.users.owner, 'POST', filesOf(page), { body: 'a' });
    expect(codeOf(answer)).toBe('503 storage_unavailable');
    expect(story.errors).toHaveLength(2);
  });

  describe('with a slow client', () => {
    const NODE_LIMIT_MS = 300_000;
    // Only these two: the sockets have timers of their own.
    beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
    afterEach(() => void vi.useRealTimers());

    /** Sends the first byte of a body of `length` bytes, and waits until the server has seen it. */
    async function begin(story: FileStory, path: string, length: number): Promise<ClientRequest> {
      const server = servers.at(-1);
      if (server === undefined) throw new Error('No server');
      const isSeen = once(server, 'request');
      const request = httpRequest(`${story.origin}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer stub:${story.users.owner}`, 'content-length': length },
      });
      request.on('error', () => undefined);
      request.write('{');
      await isSeen;
      return request;
    }
    const answerOf = async (request: ClientRequest): Promise<IncomingMessage> => {
      const [response] = (await once(request, 'response')) as [IncomingMessage];
      response.resume();
      return response;
    };

    it.each([
      ['a workspace', () => '/v1/workspaces'],
      ['a comment', ({ ws, page }: PageFixture) => `/v1/workspaces/${ws}/pages/${page}/threads`],
    ])('ends the JSON body of %s after the five minutes of Node', async (_name, pathOf) => {
      const story = await start();
      const request = await begin(story, pathOf(await makePages(story)), 100);
      const answer = answerOf(request);
      let isAnswered = false;
      request.once('response', () => (isAnswered = true));
      vi.advanceTimersByTime(NODE_LIMIT_MS - 1);
      for (let i = 0; i < 50; i += 1) await new Promise(setImmediate);
      expect(isAnswered).toBe(false);
      vi.advanceTimersByTime(1);
      const { statusCode, headers } = await answer;
      expect([statusCode, headers.connection]).toEqual([408, 'close']);
      expect(story.errors).toEqual([]);
    });

    it('gives an upload more time', async () => {
      const story = await start();
      const { page, filesOf } = await makePages(story);
      const request = await begin(story, `${filesOf(page)}?name=a.txt`, 2);
      while ((await story.countRecords()) === 0) await new Promise(setImmediate);
      vi.advanceTimersByTime(NODE_LIMIT_MS + 1);
      const answer = answerOf(request);
      request.end('}');
      expect((await answer).statusCode).toBe(201);
    });

    it('stops counting when the body is there', async () => {
      const story = await start();
      const request = await begin(story, '/v1/workspaces', 2);
      const answer = answerOf(request);
      const before = vi.getTimerCount();
      request.end('}');
      expect((await answer).statusCode).toBe(400);
      expect(vi.getTimerCount()).toBeLessThan(before);
    });
  });

  it('needs a token before anything else', async () => {
    const { origin } = await start();
    for (const path of ['/v1/file-settings', `/v1/workspaces/a/pages/b/files/c`])
      expect((await fetch(`${origin}${path}`)).status).toBe(401);
  });
});

describe('a server without file storage', () => {
  it('starts, says so and refuses files with a clear code', async () => {
    const owner = randomUUID();
    const call = createFileCall(await listen(createApiServer()));
    const settings = await call(owner, 'GET', '/v1/file-settings');
    expect(jsonOf(settings)).toEqual({ uploads: false, maxBytes: 0 });
    const files = `/v1/workspaces/${randomUUID()}/pages/${randomUUID()}/files`;
    const body = Buffer.alloc(3_000_000);
    expect(codeOf(await call(owner, 'POST', files, { body }))).toBe('501 storage_not_configured');
    const file = `${files}/${randomUUID()}`;
    expect(codeOf(await call(owner, 'GET', file))).toBe('501 storage_not_configured');
    expect(codeOf(await call(owner, 'DELETE', file))).toBe('501 storage_not_configured');
  });

  it('reads the settings, and refuses wrong ones at the start', async () => {
    expect(readFileSettings({})).toEqual({
      storage: undefined,
      maxBytes: 20_971_520,
      cleanupSeconds: 60,
    });
    expect(readFileSettings({ API_MAX_FILE_BYTES: '1000' }).maxBytes).toBe(1_000);
    for (const value of ['0', '-1', '1.5', '20MB', '5368709121'])
      expect(() => readFileSettings({ API_MAX_FILE_BYTES: value })).toThrow(NotNoteError);
    let stderr = '';
    const code = await runServer({
      env: { S3_ENDPOINT: 'http://127.0.0.1:1', S3_SECRET_ACCESS_KEY: 'hidden' },
      signals: { on: () => undefined, off: () => undefined },
      stdout: { write: () => undefined },
      stderr: { write: (text) => (stderr += text) },
    });
    expect([code, stderr]).toEqual([1, 'File storage also needs S3_BUCKET, S3_ACCESS_KEY_ID\n']);
  });

  it('ends an upload long before the clean-up counts it as abandoned', () => {
    expect(UPLOAD_LIMIT_MS).toBeLessThanOrEqual(45 * 60_000);
  });
});
