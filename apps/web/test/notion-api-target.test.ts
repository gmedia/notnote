// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { NotNoteError } from '@notnote/shared';
import type {
  EditorDocument as NotionEditorDocument,
  PagePropertyValue,
} from '@notnote/notion-import';
import { ApiClientError } from '../src/api.js';
import { toEditorDocument } from '../src/import/notion-api-target.js';
import { createHttpNotionApiTarget } from '../src/import/notion-api-target.js';

function json(status: number, data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface RecordedCall {
  readonly method: string;
  readonly path: string;
  readonly body: Record<string, unknown>;
  readonly headers: Headers;
}

function fakeApiServer(): { readonly fetchImpl: typeof fetch; readonly calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  let pageSeq = 0;
  let databaseSeq = 0;
  let propertySeq = 0;
  let rowSeq = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw, 'http://localhost');
    const method = init?.method ?? 'GET';
    let body: Record<string, unknown> = {};
    if (typeof init?.body === 'string') {
      const parsed: unknown = JSON.parse(init.body);
      if (isRecord(parsed)) body = parsed;
    }
    calls.push({ method, path: url.pathname, body, headers: new Headers(init?.headers) });
    const path = url.pathname;

    if (method === 'POST' && /^\/v1\/workspaces\/[^/]+\/pages$/.test(path)) {
      pageSeq += 1;
      return json(201, {
        id: `page-${pageSeq}`,
        title: body['title'],
        parentId: body['parentId'] ?? null,
        kind: 'page',
      });
    }
    if (method === 'PATCH' && /^\/v1\/pages\/[^/]+$/.test(path)) {
      const id = path.split('/').pop() ?? '';
      return json(200, { id, title: body['title'] ?? '', parentId: null, kind: 'page' });
    }
    if (method === 'POST' && /^\/v1\/workspaces\/[^/]+\/databases$/.test(path)) {
      databaseSeq += 1;
      const properties = Array.isArray(body['properties']) ? body['properties'] : [];
      return json(201, {
        id: `db-${databaseSeq}`,
        dataSourceId: `ds-${databaseSeq}`,
        title: body['title'],
        properties: properties.map((property, position) => ({
          ...(isRecord(property) ? property : {}),
          position,
        })),
      });
    }
    if (method === 'PATCH' && /^\/v1\/workspaces\/[^/]+\/databases\/[^/]+$/.test(path)) {
      const id = path.split('/').pop() ?? '';
      return json(200, { id, dataSourceId: 'ds-1', title: body['title'], properties: [] });
    }
    if (
      method === 'POST' &&
      /^\/v1\/workspaces\/[^/]+\/data-sources\/[^/]+\/properties$/.test(path)
    ) {
      propertySeq += 1;
      return json(201, { name: body['name'], type: body['type'], position: propertySeq });
    }
    if (method === 'POST' && /^\/v1\/workspaces\/[^/]+\/data-sources\/[^/]+\/rows$/.test(path)) {
      rowSeq += 1;
      return json(201, {
        id: `row-${rowSeq}`,
        pageId: `rowpage-${rowSeq}`,
        values: body['values'],
      });
    }
    if (
      method === 'PATCH' &&
      /^\/v1\/workspaces\/[^/]+\/data-sources\/[^/]+\/rows\/[^/]+$/.test(path)
    ) {
      const id = path.split('/').pop() ?? '';
      return json(200, { id, pageId: `rowpage-${id}`, values: body['values'] });
    }
    if (method === 'POST' && /^\/v1\/workspaces\/[^/]+\/pages\/[^/]+\/updates$/.test(path)) {
      return json(201, { seq: '1', createdAt: '2026-01-01T00:00:00.000Z' });
    }
    if (method === 'PUT' && /^\/v1\/workspaces\/[^/]+\/pages\/[^/]+\/search-text$/.test(path)) {
      return new Response(null, { status: 204 });
    }
    return json(404, { error: { code: 'not_found', message: `Unexpected ${method} ${path}` } });
  };
  return { fetchImpl, calls };
}

describe('toEditorDocument', () => {
  it('maps every block node, inline node and mark of the import package', () => {
    const document: NotionEditorDocument = {
      type: 'doc',
      content: [
        {
          type: 'heading',
          attrs: { level: 2 },
          content: [
            {
              type: 'text',
              text: 'Title',
              marks: [
                { type: 'bold' },
                { type: 'italic' },
                { type: 'strike' },
                { type: 'underline' },
                { type: 'code' },
                { type: 'link', attrs: { href: 'https://example.com' } },
                { type: 'color', attrs: { color: 'red' } },
              ],
            },
          ],
        },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'A' },
            { type: 'hardBreak' },
            { type: 'mention', attrs: { id: 'u1', kind: 'user', label: 'Ada' } },
          ],
        },
        {
          type: 'codeBlock',
          attrs: { language: 'ts' },
          content: [{ type: 'text', text: 'const x = 1;' }],
        },
        {
          type: 'blockquote',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Quote' }] }],
        },
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Item' }] }],
            },
          ],
        },
        {
          type: 'orderedList',
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'One' }] }],
            },
          ],
        },
        {
          type: 'taskList',
          content: [
            {
              type: 'taskItem',
              attrs: { checked: true },
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Done' }] }],
            },
          ],
        },
        {
          type: 'toggle',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'More' }] }],
        },
        {
          type: 'callout',
          attrs: { icon: '💡' },
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Note' }] }],
        },
        {
          type: 'table',
          content: [
            {
              type: 'tableRow',
              content: [
                {
                  type: 'tableHeader',
                  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'H' }] }],
                },
                {
                  type: 'tableCell',
                  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'C' }] }],
                },
              ],
            },
          ],
        },
        {
          type: 'columns',
          content: [
            {
              type: 'column',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Col' }] }],
            },
          ],
        },
        { type: 'image', attrs: { src: 'https://example.com/a.png', alt: 'a' } },
        { type: 'file', attrs: { url: 'https://example.com/a.pdf', name: 'a.pdf' } },
        {
          type: 'bookmark',
          attrs: { url: 'https://example.com', title: 'Example', description: 'Desc' },
        },
        { type: 'childPage', attrs: { pageId: 'p1', title: 'Child' } },
        { type: 'equation', attrs: { expression: 'x^2' } },
        {
          type: 'syncedBlock',
          attrs: { sourceId: 's1' },
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Shared' }] }],
        },
        { type: 'horizontalRule' },
      ],
    };

    expect(toEditorDocument(document)).toEqual({
      type: 'doc',
      content: [
        {
          type: 'heading',
          attrs: { level: 2 },
          content: [
            {
              type: 'text',
              text: 'Title',
              marks: [
                { type: 'bold' },
                { type: 'italic' },
                { type: 'strike' },
                { type: 'underline' },
                { type: 'code' },
                { type: 'link', attrs: { href: 'https://example.com' } },
                { type: 'color', attrs: { color: 'red' } },
              ],
            },
          ],
        },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'A' },
            { type: 'hardBreak' },
            { type: 'mention', attrs: { id: 'u1', kind: 'user', label: 'Ada' } },
          ],
        },
        {
          type: 'codeBlock',
          attrs: { language: 'ts' },
          content: [{ type: 'text', text: 'const x = 1;' }],
        },
        {
          type: 'blockquote',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Quote' }] }],
        },
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Item' }] }],
            },
          ],
        },
        {
          type: 'orderedList',
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'One' }] }],
            },
          ],
        },
        {
          type: 'taskList',
          content: [
            {
              type: 'taskItem',
              attrs: { checked: true },
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Done' }] }],
            },
          ],
        },
        {
          type: 'toggle',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'More' }] }],
        },
        {
          type: 'callout',
          attrs: { icon: '💡' },
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Note' }] }],
        },
        {
          type: 'table',
          content: [
            {
              type: 'tableRow',
              content: [
                {
                  type: 'tableHeader',
                  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'H' }] }],
                },
                {
                  type: 'tableCell',
                  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'C' }] }],
                },
              ],
            },
          ],
        },
        {
          type: 'columns',
          content: [
            {
              type: 'column',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Col' }] }],
            },
          ],
        },
        { type: 'image', attrs: { src: 'https://example.com/a.png', alt: 'a' } },
        { type: 'file', attrs: { url: 'https://example.com/a.pdf', name: 'a.pdf' } },
        {
          type: 'bookmark',
          attrs: { url: 'https://example.com', title: 'Example', description: 'Desc' },
        },
        { type: 'childPage', attrs: { pageId: 'p1', title: 'Child' } },
        { type: 'equation', attrs: { expression: 'x^2' } },
        {
          type: 'syncedBlock',
          attrs: { sourceId: 's1' },
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Shared' }] }],
        },
        { type: 'horizontalRule' },
      ],
    });
  });
});

describe('createHttpNotionApiTarget pages', () => {
  it('creates a page with its look, is idempotent by key and applies changes to it', async () => {
    const server = fakeApiServer();
    const target = createHttpNotionApiTarget({
      workspaceId: 'ws-1',
      subject: 'alice',
      fetchImpl: server.fetchImpl,
    });
    expect(await target.createPage({ key: 'k1', parentId: null, title: 'First' })).toEqual({
      id: 'page-1',
    });
    expect(server.calls).toHaveLength(1);
    expect(server.calls[0]?.method).toBe('POST');
    expect(server.calls[0]?.path).toBe('/v1/workspaces/ws-1/pages');
    expect(server.calls[0]?.body).toEqual({ title: 'First', parentId: null });
    expect(target.firstPageId()).toBe('page-1');
    expect(target.createdPageCount()).toBe(1);

    expect(
      await target.createPage({
        key: 'k1',
        parentId: null,
        title: 'First',
        icon: null,
        cover: null,
      }),
    ).toEqual({ id: 'page-1' });
    expect(server.calls).toHaveLength(1);

    expect(
      await target.createPage({
        key: 'k1',
        parentId: null,
        title: 'Renamed',
        icon: '🚀',
        cover: 'https://example.com/cover.png',
      }),
    ).toEqual({ id: 'page-1' });
    const patches = server.calls.filter((call) => call.method === 'PATCH');
    expect(patches).toHaveLength(2);
    expect(patches[0]?.path).toBe('/v1/pages/page-1');
    expect(patches[0]?.body).toEqual({ title: 'Renamed' });
    expect(patches[1]?.body).toEqual({ icon: '🚀', cover: 'https://example.com/cover.png' });

    await target.createPage({
      key: 'k1',
      parentId: null,
      title: 'Renamed',
      icon: '🚀',
      cover: 'https://example.com/cover.png',
    });
    expect(server.calls.filter((call) => call.method === 'PATCH')).toHaveLength(2);
    expect(target.createdPageCount()).toBe(1);

    expect(
      await target.createPage({
        key: 'k2',
        parentId: 'page-1',
        title: 'With look',
        icon: '📌',
        cover: 'https://example.com/two.png',
      }),
    ).toEqual({ id: 'page-2' });
    const secondCreate = server.calls.filter(
      (call) => call.method === 'POST' && call.path === '/v1/workspaces/ws-1/pages',
    )[1];
    expect(secondCreate?.body).toEqual({
      title: 'With look',
      parentId: 'page-1',
      icon: '📌',
      cover: 'https://example.com/two.png',
    });
    expect(target.createdPageCount()).toBe(2);
  });

  it('maps an API 403 to unauthorized and keeps 401, 429, 503 and network codes', async () => {
    const forbidden = createHttpNotionApiTarget({
      workspaceId: 'ws-1',
      subject: 'alice',
      fetchImpl: () =>
        Promise.resolve(json(403, { error: { code: 'forbidden', message: 'Forbidden' } })),
    });
    const forbiddenError: unknown = await forbidden
      .createPage({ key: 'k', parentId: null, title: 'No' })
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(forbiddenError).toBeInstanceOf(NotNoteError);
    expect((forbiddenError as NotNoteError).code).toBe('unauthorized');
    expect((forbiddenError as NotNoteError).message).toBe('Forbidden');

    for (const status of [401, 429, 503]) {
      const target = createHttpNotionApiTarget({
        workspaceId: 'ws-1',
        subject: 'alice',
        fetchImpl: () =>
          Promise.resolve(json(status, { error: { code: 'invalid_token', message: 'Refused' } })),
      });
      const failure: unknown = await target
        .createPage({ key: 'k', parentId: null, title: 'No' })
        .then(
          () => null,
          (error: unknown) => error,
        );
      expect(failure).toBeInstanceOf(ApiClientError);
      expect((failure as ApiClientError).status).toBe(status);
      expect((failure as ApiClientError).code).toBe('invalid_token');
    }

    const offline = createHttpNotionApiTarget({
      workspaceId: 'ws-1',
      subject: 'alice',
      fetchImpl: () => Promise.reject(new TypeError('offline')),
    });
    const offlineError: unknown = await offline
      .createPage({ key: 'k', parentId: null, title: 'No' })
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(offlineError).toBeInstanceOf(ApiClientError);
    expect((offlineError as ApiClientError).code).toBe('network_error');
  });
});

describe('createHttpNotionApiTarget databases and rows', () => {
  it('creates a database, renames it on a repeated key and adds columns once', async () => {
    const server = fakeApiServer();
    const target = createHttpNotionApiTarget({
      workspaceId: 'ws-1',
      subject: 'alice',
      fetchImpl: server.fetchImpl,
    });
    expect(
      await target.createDatabase({
        key: 'db-key',
        parentId: 'page-1',
        title: 'Tasks',
        titleColumn: 'Name',
      }),
    ).toEqual({ id: 'db-1' });
    expect(server.calls[0]?.path).toBe('/v1/workspaces/ws-1/databases');
    expect(server.calls[0]?.body).toEqual({
      title: 'Tasks',
      properties: [{ name: 'Name', type: 'title' }],
      parentId: 'page-1',
    });
    expect(target.createdDatabaseCount()).toBe(1);

    await target.createDatabase({
      key: 'db-key',
      parentId: 'page-1',
      title: 'Projects',
      titleColumn: 'Name',
    });
    expect(server.calls.filter((call) => call.method === 'POST')).toHaveLength(1);
    expect(server.calls[1]?.method).toBe('PATCH');
    expect(server.calls[1]?.path).toBe('/v1/workspaces/ws-1/databases/db-1');
    expect(server.calls[1]?.body).toEqual({ title: 'Projects' });

    await target.createDatabase({
      key: 'db-top',
      parentId: null,
      title: 'Top',
      titleColumn: 'Name',
    });
    const topCreate = server.calls.filter(
      (call) => call.path === '/v1/workspaces/ws-1/databases',
    )[1];
    expect(topCreate?.body).toEqual({
      title: 'Top',
      properties: [{ name: 'Name', type: 'title' }],
    });
    expect(target.createdDatabaseCount()).toBe(2);

    await target.addProperty({ databaseId: 'db-1', name: 'Status', type: 'select' });
    const propertyCall = server.calls.find(
      (call) => call.path === '/v1/workspaces/ws-1/data-sources/ds-1/properties',
    );
    expect(propertyCall?.body).toEqual({ name: 'Status', type: 'select' });
    const countAfterAdd = server.calls.length;
    await target.addProperty({ databaseId: 'db-1', name: 'Status', type: 'select' });
    expect(server.calls).toHaveLength(countAfterAdd);

    await expect(
      target.addProperty({ databaseId: 'db-1', name: 'Other', type: 'title' }),
    ).rejects.toThrow(/only have one title column/);
    await expect(
      target.addProperty({ databaseId: 'missing', name: 'X', type: 'text' }),
    ).rejects.toThrow(/Unknown database/);
  });

  it('maps every supported row value, is idempotent and clears values on update', async () => {
    const server = fakeApiServer();
    const target = createHttpNotionApiTarget({
      workspaceId: 'ws-1',
      subject: 'alice',
      fetchImpl: server.fetchImpl,
    });
    await target.createDatabase({
      key: 'db-key',
      parentId: null,
      title: 'Tasks',
      titleColumn: 'Name',
    });
    for (const [name, type] of [
      ['Notes', 'text'],
      ['Score', 'number'],
      ['Done', 'checkbox'],
      ['Kind', 'select'],
      ['Tags', 'multi_select'],
      ['Stage', 'status'],
      ['Due', 'date'],
      ['Link', 'url'],
      ['Mail', 'email'],
      ['Phone', 'phone'],
    ] as const) {
      await target.addProperty({ databaseId: 'db-1', name, type });
    }

    const values = new Map<string, PagePropertyValue | null>([
      ['Name', 'Row one'],
      ['Notes', 'Hello'],
      ['Score', 42],
      ['Done', true],
      ['Kind', 'Bug'],
      ['Tags', ['a', 'b']],
      ['Stage', 'Doing'],
      ['Due', '2026-02-03'],
      ['Link', 'https://example.com'],
      ['Mail', 'a@b.co'],
      ['Phone', '12345'],
    ]);
    expect(await target.addRow({ key: 'row-key', databaseId: 'db-1', values })).toEqual({
      id: 'row-1',
      pageId: 'rowpage-1',
    });
    const rowCreate = server.calls.find(
      (call) => call.method === 'POST' && call.path.endsWith('/data-sources/ds-1/rows'),
    );
    expect(rowCreate?.body).toEqual({
      values: {
        Name: 'Row one',
        Notes: 'Hello',
        Score: 42,
        Done: true,
        Kind: 'Bug',
        Tags: ['a', 'b'],
        Stage: 'Doing',
        Due: '2026-02-03',
        Link: 'https://example.com',
        Mail: 'a@b.co',
        Phone: '12345',
      },
    });
    expect(target.createdRowCount()).toBe(1);
    const callsAfterCreate = server.calls.length;

    expect(await target.addRow({ key: 'row-key', databaseId: 'db-1', values })).toEqual({
      id: 'row-1',
      pageId: 'rowpage-1',
    });
    expect(server.calls).toHaveLength(callsAfterCreate);

    const changed = new Map<string, PagePropertyValue | null>([
      ['Name', 'Row one'],
      ['Notes', 'Changed'],
      ['Score', 43],
      ['Done', true],
      ['Kind', 'Bug'],
      ['Stage', 'Doing'],
      ['Due', '2026-02-03'],
      ['Link', 'https://example.com'],
      ['Mail', 'a@b.co'],
      ['Phone', '12345'],
    ]);
    expect(await target.addRow({ key: 'row-key', databaseId: 'db-1', values: changed })).toEqual({
      id: 'row-1',
      pageId: 'rowpage-1',
    });
    const rowPatch = server.calls.find((call) => call.method === 'PATCH');
    expect(rowPatch?.path).toBe('/v1/workspaces/ws-1/data-sources/ds-1/rows/row-1');
    expect(rowPatch?.body).toEqual({
      values: { Notes: 'Changed', Score: 43, Tags: null },
    });
    expect(
      server.calls.filter(
        (call) => call.method === 'POST' && call.path.endsWith('/data-sources/ds-1/rows'),
      ),
    ).toHaveLength(1);
    expect(target.createdRowCount()).toBe(1);

    const beforeUpdate = server.calls.length;
    await target.updateRow({
      databaseId: 'db-1',
      rowId: 'row-1',
      values: new Map<string, PagePropertyValue | null>([
        ['Notes', null],
        ['Score', 7],
        ['Name', null],
        ['Done', null],
        ['Unknown', null],
      ]),
    });
    expect(server.calls).toHaveLength(beforeUpdate + 1);
    const updateCall = server.calls.at(-1);
    expect(updateCall?.method).toBe('PATCH');
    expect(updateCall?.body).toEqual({ values: { Notes: null, Score: 7 } });

    await expect(
      target.addRow({
        key: 'bad-shape',
        databaseId: 'db-1',
        values: new Map<string, PagePropertyValue | null>([['Score', 'not a number']]),
      }),
    ).rejects.toThrow(/Invalid value for column "Score"/);
    await expect(
      target.addRow({
        key: 'bad-column',
        databaseId: 'db-1',
        values: new Map<string, PagePropertyValue | null>([['Missing', 'x']]),
      }),
    ).rejects.toThrow(/Unknown column "Missing"/);
  });

  it('writes page content updates, indexes the search text and builds URLs', async () => {
    const server = fakeApiServer();
    const target = createHttpNotionApiTarget({
      workspaceId: 'ws-1',
      subject: 'alice',
      fetchImpl: server.fetchImpl,
    });
    await target.createDatabase({
      key: 'db-key',
      parentId: null,
      title: 'Tasks',
      titleColumn: 'Name',
    });
    await target.writePageDocument({
      pageId: 'page-1',
      document: {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: 'Hello from the Notion API import.' }],
          },
        ],
      },
    });
    const updateCall = server.calls.find((call) => call.path.endsWith('/pages/page-1/updates'));
    expect(updateCall?.method).toBe('POST');
    expect(updateCall?.path).toBe('/v1/workspaces/ws-1/pages/page-1/updates');
    expect(typeof updateCall?.body['update']).toBe('string');
    expect((updateCall?.body['update'] as string).length).toBeGreaterThan(0);
    const searchCall = server.calls.find((call) => call.path.endsWith('/pages/page-1/search-text'));
    expect(searchCall?.method).toBe('PUT');
    expect(searchCall?.path).toBe('/v1/workspaces/ws-1/pages/page-1/search-text');
    expect(searchCall?.body['text']).toContain('Hello from the Notion API import.');

    const pageUrl = new URL(target.urlOf({ kind: 'page', id: 'page-1' }));
    expect(pageUrl.searchParams.get('view')).toBe('page');
    expect(pageUrl.searchParams.get('page')).toBe('page-1');
    const databaseUrl = new URL(target.urlOf({ kind: 'database', id: 'db-1' }));
    expect(databaseUrl.searchParams.get('db')).toBe('ds-1');
    expect(() => target.urlOf({ kind: 'database', id: 'missing' })).toThrow(/Unknown database/);
  });

  it('replaces content written before when the same page is written again', async () => {
    const server = fakeApiServer();
    const target = createHttpNotionApiTarget({
      workspaceId: 'ws-1',
      subject: 'alice',
      fetchImpl: server.fetchImpl,
    });
    const document = (text: string): NotionEditorDocument => ({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
    });
    await target.writePageDocument({ pageId: 'page-1', document: document('First version') });
    await target.writePageDocument({ pageId: 'page-1', document: document('Second version') });
    const updates = server.calls
      .filter((call) => call.path.endsWith('/pages/page-1/updates'))
      .map((call) => (typeof call.body['update'] === 'string' ? call.body['update'] : ''));
    expect(updates.length).toBeGreaterThanOrEqual(2);
    const doc = new Y.Doc();
    for (const update of updates) {
      const binary = atob(update);
      Y.applyUpdate(
        doc,
        Uint8Array.from(binary, (char) => char.charCodeAt(0)),
      );
    }
    const xml = doc.getXmlFragment('content').toString();
    doc.destroy();
    expect(xml).toContain('Second version');
    expect(xml).not.toContain('First version');
    const searchTexts = server.calls
      .filter((call) => call.path.endsWith('/pages/page-1/search-text'))
      .map((call) => call.body['text']);
    expect(searchTexts.at(-1)).toContain('Second version');
  });
});
