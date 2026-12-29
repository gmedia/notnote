import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { createInMemoryWorkspacePageStore } from '../src/in-memory-store';
import type { WorkspaceDto, WorkspacePageStore } from '../src/repository';
import { runServer } from '../src/server';

const MISSING_ID = '99999999-9999-4999-8999-999999999999';

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function startServer(
  store: WorkspacePageStore = createInMemoryWorkspacePageStore(),
): Promise<string> {
  const signals = new EventEmitter();
  const errors: string[] = [];
  let onListening: (url: string) => void = () => undefined;
  const listening = new Promise<string>((resolve) => {
    onListening = resolve;
  });
  const done = runServer({
    env: { API_HOST: '127.0.0.1', API_PORT: '0' },
    signals,
    stdout: {
      write: (text: string) => {
        const prefix = 'Listening on ';
        if (text.startsWith(prefix)) onListening(text.slice(prefix.length).trim());
      },
    },
    stderr: { write: (text: string) => errors.push(text) },
    store,
  });
  cleanups.push(async () => {
    signals.emit('SIGTERM');
    expect(await done).toBe(0);
    expect(errors).toEqual([]);
  });
  return Promise.race([
    listening,
    done.then((code) => {
      throw new Error(`Server exited early with ${code}: ${errors.join('')}`);
    }),
  ]);
}

async function api(
  url: string,
  user: string | undefined,
  method: string,
  path: string,
  body?: unknown,
) {
  const response = await fetch(`${url}${path}`, {
    method,
    headers: {
      ...(user === undefined ? {} : { authorization: `Bearer stub:${user}` }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  const json: unknown = text === '' ? undefined : JSON.parse(text);
  return { status: response.status, headers: response.headers, json };
}

function errorCode(json: unknown): string {
  return (json as { error: { code: string } }).error.code;
}

async function createWorkspace(url: string, user: string, name: string, slug: string) {
  const created = await api(url, user, 'POST', '/v1/workspaces', { name, slug });
  expect(created.status).toBe(201);
  return created.json as WorkspaceDto;
}

async function listItem(url: string, user: string, id: string) {
  const list = await api(url, user, 'GET', '/v1/workspaces');
  expect(list.status).toBe(200);
  return (list.json as WorkspaceDto[]).find((item) => item.id === id);
}

describe('workspace detail and rename', () => {
  it('returns the exact list item and renames without touching id or slug', async () => {
    const url = await startServer();
    const ws = await createWorkspace(url, 'alice', 'Old Name', 'team-slug');
    const other = await createWorkspace(url, 'alice', 'Other', 'other-slug');
    const path = `/v1/workspaces/${ws.id}`;

    const detail = await api(url, 'alice', 'GET', path);
    expect(detail.status).toBe(200);
    expect(Object.keys(detail.json as object)).toEqual(['id', 'name', 'slug', 'createdAt']);
    expect(detail.json).toEqual(await listItem(url, 'alice', ws.id));
    const upper = await api(url, 'alice', 'GET', `/v1/workspaces/${ws.id.toUpperCase()}`);
    expect(upper.json).toEqual(detail.json);

    const renamed = await api(url, 'alice', 'PATCH', path, { name: '  New Team Name  ' });
    expect(renamed.status).toBe(200);
    expect(renamed.json).toEqual({ ...ws, name: 'New Team Name' });
    expect(await listItem(url, 'alice', ws.id)).toEqual(renamed.json);
    expect((await api(url, 'alice', 'GET', path)).json).toEqual(renamed.json);
    expect(await listItem(url, 'alice', other.id)).toEqual(other);

    const conflict = await api(url, 'alice', 'POST', '/v1/workspaces', {
      name: 'Again',
      slug: 'team-slug',
    });
    expect(conflict.status).toBe(409);
    expect(errorCode(conflict.json)).toBe('workspace_slug_conflict');
  });

  it('rejects invalid bodies with 400 and keeps the old name', async () => {
    const url = await startServer();
    const ws = await createWorkspace(url, 'alice', 'Old Name', 'team-slug');
    const path = `/v1/workspaces/${ws.id}`;
    const invalid: unknown[] = [
      { name: '' },
      { name: '   ' },
      { name: 'x'.repeat(201) },
      { name: 'x'.repeat(500) },
      { name: 'ok', slug: 'hijack' },
      { slug: 'hijack' },
      {},
      { name: 42 },
      { name: null },
      { name: 'bad\0name' },
      { name: 'bad\ud800name' },
    ];
    for (const body of invalid) {
      const result = await api(url, 'alice', 'PATCH', path, body);
      expect(result.status, JSON.stringify(body)).toBe(400);
      expect(errorCode(result.json)).toBe('invalid_body');
      expect((await api(url, 'alice', 'GET', path)).json).toEqual(ws);
    }

    const longest = 'x'.repeat(200);
    const accepted = await api(url, 'alice', 'PATCH', path, { name: longest });
    expect(accepted.status).toBe(200);
    expect(accepted.json).toEqual({ ...ws, name: longest });
  });

  it('hides workspaces from non-members exactly like the pages list', async () => {
    const url = await startServer();
    const ws = await createWorkspace(url, 'alice', 'Private', 'private-slug');
    await createWorkspace(url, 'bob', 'Bob Space', 'bob-slug');

    for (const id of [ws.id, MISSING_ID]) {
      const pages = await api(url, 'bob', 'GET', `/v1/workspaces/${id}/pages`);
      expect(pages.status).toBe(404);
      expect(errorCode(pages.json)).toBe('workspace_not_found');
      const attempts = [
        await api(url, 'bob', 'GET', `/v1/workspaces/${id}`),
        await api(url, 'bob', 'PATCH', `/v1/workspaces/${id}`, { name: 'Hijacked' }),
        await api(url, 'bob', 'PATCH', `/v1/workspaces/${id}`, { name: '' }),
      ];
      for (const attempt of attempts) {
        expect(attempt.status).toBe(pages.status);
        expect(attempt.json).toEqual(pages.json);
      }
    }
    expect((await api(url, 'alice', 'GET', `/v1/workspaces/${ws.id}`)).json).toEqual(ws);
  });

  it('rejects bad ids, missing auth, and other methods', async () => {
    const url = await startServer();
    const ws = await createWorkspace(url, 'alice', 'Space', 'space-slug');
    const path = `/v1/workspaces/${ws.id}`;

    for (const [method, body] of [['GET'], ['PATCH', { name: 'New' }]] as const) {
      const bad = await api(url, 'alice', method, '/v1/workspaces/bad', body);
      expect(bad.status).toBe(400);
      expect(errorCode(bad.json)).toBe('invalid_workspace_id');
      const anonymous = await api(url, undefined, method, path, body);
      expect(anonymous.status).toBe(401);
      expect(errorCode(anonymous.json)).toBe('invalid_token');
    }
    for (const method of ['POST', 'DELETE']) {
      const wrong = await api(url, 'alice', method, path);
      expect(wrong.status).toBe(405);
      expect(wrong.headers.get('allow')).toBe('GET, PATCH');
    }
    expect((await api(url, 'alice', 'GET', path)).json).toEqual(ws);
  });

  it('answers 404 when a store does not implement the optional methods', async () => {
    const { getWorkspace, renameWorkspace, ...legacy } = createInMemoryWorkspacePageStore();
    expect(getWorkspace).toBeTypeOf('function');
    expect(renameWorkspace).toBeTypeOf('function');
    const url = await startServer(legacy);
    const ws = await createWorkspace(url, 'alice', 'Space', 'space-slug');
    const path = `/v1/workspaces/${ws.id}`;
    for (const result of [
      await api(url, 'alice', 'GET', path),
      await api(url, 'alice', 'PATCH', path, { name: 'New' }),
    ]) {
      expect(result.status).toBe(404);
      expect(errorCode(result.json)).toBe('workspace_not_found');
    }
  });
});
