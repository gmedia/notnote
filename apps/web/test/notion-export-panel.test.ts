// @vitest-environment jsdom
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ImportPanel } from '../src/components/import-panel.js';
import { DatabaseChanges, databaseChanges } from '../src/database-changes.js';
import { buildZip } from './helpers/zip-fixture.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const PAGE_A = '0123456789abcdef0123456789abcdef';
const PAGE_B = '11111111111111111111111111111111';
const DB_ID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const R1 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Expected value to be present');
  return value;
}

async function flush(turns = 2): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function flushUntil(check: () => boolean): Promise<void> {
  for (let i = 0; i < 150 && !check(); i += 1) await flush(1);
  if (!check()) {
    const status = host?.querySelector('[data-testid="notion-export-status"]')?.textContent;
    const error = host?.querySelector('[data-testid="notion-export-error"]')?.textContent;
    throw new Error(`Import did not reach expected state. status=${status} error=${error}`);
  }
}

interface FakeFetchOptions {
  readonly gateFirstPage?: Promise<void>;
  readonly failPageTitles?: ReadonlySet<string>;
}

function fakeFetchRecorder(options: FakeFetchOptions = {}) {
  const calls: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
  let pageSeq = 0;
  let dbSeq = 0;
  let rowSeq = 0;
  let gatedUsed = false;

  const fetchImpl: typeof fetch = async (input, init) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const path = new URL(raw, 'http://localhost').pathname;
    const method = init?.method ?? 'GET';
    const body =
      typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    calls.push({ method, path, body });

    const json = (status: number, data: unknown) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { 'content-type': 'application/json' },
      });

    if (method === 'POST' && /\/pages$/.test(path)) {
      if (options.gateFirstPage !== undefined && !gatedUsed) {
        gatedUsed = true;
        await options.gateFirstPage;
      }
      if (
        typeof body['title'] === 'string' &&
        options.failPageTitles?.has(body['title']) === true
      ) {
        return json(403, { error: { message: 'Forbidden', code: 'forbidden' } });
      }
      pageSeq += 1;
      return json(201, {
        id: `p-${pageSeq}`,
        title: body['title'] ?? '',
        parentId: body['parentId'] ?? null,
        kind: 'page',
      });
    }
    if (method === 'POST' && /\/databases$/.test(path)) {
      dbSeq += 1;
      const properties = Array.isArray(body['properties']) ? body['properties'] : [];
      return json(201, {
        id: `db-${dbSeq}`,
        dataSourceId: `ds-${dbSeq}`,
        title: body['title'] ?? '',
        properties: properties.map((p, position) => ({
          ...(typeof p === 'object' && p !== null ? p : {}),
          position,
        })),
      });
    }
    if (method === 'POST' && /\/data-sources\/[^/]+\/rows$/.test(path)) {
      rowSeq += 1;
      return json(201, {
        id: `r-${rowSeq}`,
        pageId: `rp-${rowSeq}`,
        values: body['values'] ?? {},
      });
    }
    if (method === 'POST' && /\/pages\/[^/]+\/updates$/.test(path)) {
      return json(201, { seq: String(calls.length), createdAt: '2026-01-01T00:00:00.000Z' });
    }
    if (method === 'PUT' && path.endsWith('/search-text'))
      return new Response(null, { status: 204 });
    return json(404, { error: { message: `Unexpected ${method} ${path}` } });
  };

  return { fetchImpl, calls };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolveFn: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    resolveFn = resolve;
  });
  return { promise, resolve: resolveFn };
}

function sampleZip(): Uint8Array {
  const folder = `Plan ${PAGE_A}`;
  return buildZip([
    { path: `${folder}.md`, data: '# Plan\n\nPlan body text.' },
    { path: `${folder}/Child ${PAGE_B}.md`, data: '# Child\n\nChild text.' },
    { path: `Tasks ${DB_ID}.csv`, data: 'Name,Score\nOne,1\nTwo,2\n' },
    { path: `Tasks ${DB_ID}/One ${R1}.md`, data: '# One\n\nScore: 1\n\nRow one body.\n' },
  ]);
}

let host: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  host = globalThis.document.createElement('div');
  globalThis.document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  if (root !== null) await act(async () => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function query<T extends Element>(selector: string): T {
  return must(host?.querySelector<T>(selector) ?? undefined);
}

function setFiles(input: HTMLInputElement, files: readonly File[]): void {
  Object.defineProperty(input, 'files', { value: files, configurable: true });
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('ImportPanel Notion export section', () => {
  it('renders the section, accessible file input, hint, primary Import button and keeps sample import', () => {
    act(() => {
      must(root).render(
        h(ImportPanel, { workspaceId: 'ws-1', subject: 'alice', onImported: () => {} }),
      );
    });
    expect(query('[aria-label="Import a Notion export (Markdown and CSV)"]')).toBeDefined();
    const input = query<HTMLInputElement>('[data-testid="notion-export-file-input"]');
    expect(input.type).toBe('file');
    expect(input.getAttribute('accept')).toBe('.zip,.md,.csv');
    expect(input.hasAttribute('multiple')).toBe(true);
    expect(query(`label[for="${input.id}"]`).textContent).toContain('Notion export files');
    expect(host?.textContent).toContain('Export all workspace content');
    expect(host?.textContent).toContain('Markdown & CSV');
    expect(host?.textContent).toContain('zip');
    const button = query<HTMLButtonElement>('[data-testid="notion-export-import-button"]');
    expect(button.textContent).toBe('Import');
    expect(button.className).toContain('nn-button-primary');
    expect(query('[data-testid="import-sample-button"]').textContent).toBe('Import sample page');
    expect(query('[data-testid="import-unmigratable-notice"]').textContent).toContain(
      'permissions',
    );
  });

  it('shows a clear error and makes no requests when no files are chosen', async () => {
    const fake = fakeFetchRecorder();
    act(() => {
      must(root).render(
        h(ImportPanel, {
          workspaceId: 'ws-1',
          subject: 'alice',
          onImported: () => {},
          fetchImpl: fake.fetchImpl,
        }),
      );
    });
    act(() => query<HTMLButtonElement>('[data-testid="notion-export-import-button"]').click());
    await flush();
    expect(query('[data-testid="notion-export-error"]').textContent).toContain(
      'Choose a Notion .zip export',
    );
    expect(fake.calls).toHaveLength(0);
  });

  it('imports a zip, shows progress summary and calls onImported and refreshes database list', async () => {
    const fake = fakeFetchRecorder();
    let importedCount = 0;
    const refreshedScopes: string[] = [];
    const unsub = databaseChanges.subscribeListRefresh((scope) => {
      refreshedScopes.push(`${scope.workspaceId}:${scope.subject}`);
    });
    try {
      act(() => {
        must(root).render(
          h(ImportPanel, {
            workspaceId: 'ws-1',
            subject: 'alice',
            onImported: () => {
              importedCount += 1;
            },
            fetchImpl: fake.fetchImpl,
          }),
        );
      });
      const input = query<HTMLInputElement>('[data-testid="notion-export-file-input"]');
      const zipFile = new File([sampleZip()], 'notion-export.zip', { type: 'application/zip' });
      act(() => setFiles(input, [zipFile]));
      expect(query('[data-testid="notion-export-selection"]').textContent).toContain(
        'notion-export.zip',
      );

      act(() => query<HTMLButtonElement>('[data-testid="notion-export-import-button"]').click());
      await flushUntil(() => host?.querySelector('[data-testid="notion-export-summary"]') !== null);

      expect(query('[data-testid="notion-export-status"]').getAttribute('data-state')).toBe('done');
      expect(query('[data-testid="notion-export-pages-created"]').textContent).toBe('2');
      expect(query('[data-testid="notion-export-databases-created"]').textContent).toBe('1');
      expect(query('[data-testid="notion-export-rows-created"]').textContent).toBe('2');
      expect(query('[data-testid="notion-export-files-skipped"]').textContent).toBe('0');
      expect(
        query<HTMLAnchorElement>('[data-testid="notion-export-open-page"]').getAttribute('href'),
      ).toContain('page=p-1');
      expect(importedCount).toBe(1);
      expect(refreshedScopes).toEqual(['ws-1:alice']);
    } finally {
      unsub();
    }
  });

  it('sends the created page as the parent of a database inside it, and none at the top level', async () => {
    const fake = fakeFetchRecorder();
    act(() => {
      must(root).render(
        h(ImportPanel, {
          workspaceId: 'ws-1',
          subject: 'alice',
          onImported: () => {},
          fetchImpl: fake.fetchImpl,
        }),
      );
    });
    const zip = buildZip([
      { path: `Plan ${PAGE_A}.md`, data: '# Plan\n\nText.' },
      { path: `Plan ${PAGE_A}/Nested ${PAGE_B}.csv`, data: 'Name\nOne\n' },
      { path: `Top ${DB_ID}.csv`, data: 'Name\nTwo\n' },
    ]);
    act(() =>
      setFiles(query<HTMLInputElement>('[data-testid="notion-export-file-input"]'), [
        new File([zip], 'nested.zip', { type: 'application/zip' }),
      ]),
    );
    act(() => query<HTMLButtonElement>('[data-testid="notion-export-import-button"]').click());
    await flushUntil(() => host?.querySelector('[data-testid="notion-export-summary"]') !== null);
    const bodies = fake.calls.filter((c) => c.path.endsWith('/databases')).map((c) => c.body);
    const properties = [{ name: 'Name', type: 'title' }];
    expect(bodies).toHaveLength(2);
    expect(bodies).toContainEqual({ title: 'Nested', properties, parentId: 'p-1' });
    expect(bodies).toContainEqual({ title: 'Top', properties });
  });

  it('disables controls and prevents a second concurrent run while importing', async () => {
    const gate = deferred();
    const fake = fakeFetchRecorder({ gateFirstPage: gate.promise });
    let importedCount = 0;
    act(() => {
      must(root).render(
        h(ImportPanel, {
          workspaceId: 'ws-1',
          subject: 'alice',
          onImported: () => {
            importedCount += 1;
          },
          fetchImpl: fake.fetchImpl,
        }),
      );
    });
    const input = query<HTMLInputElement>('[data-testid="notion-export-file-input"]');
    const button = query<HTMLButtonElement>('[data-testid="notion-export-import-button"]');
    act(() =>
      setFiles(input, [new File([sampleZip()], 'export.zip', { type: 'application/zip' })]),
    );
    act(() => {
      button.click();
      button.click();
    });
    await flushUntil(
      () =>
        query('[data-testid="notion-export-status"]').textContent?.includes(
          'Importing page 1 of 2',
        ) === true,
    );

    expect(query<HTMLInputElement>('[data-testid="notion-export-file-input"]').disabled).toBe(true);
    expect(query<HTMLButtonElement>('[data-testid="notion-export-import-button"]').disabled).toBe(
      true,
    );
    expect(query<HTMLButtonElement>('[data-testid="import-sample-button"]').disabled).toBe(true);
    const createPagePostsBefore = fake.calls.filter((c) => /\/pages$/.test(c.path)).length;
    expect(createPagePostsBefore).toBe(1);

    act(() => gate.resolve());
    await flushUntil(() => host?.querySelector('[data-testid="notion-export-summary"]') !== null);
    expect(importedCount).toBe(1);
    expect(query<HTMLButtonElement>('[data-testid="notion-export-import-button"]').disabled).toBe(
      false,
    );
    expect(query<HTMLInputElement>('[data-testid="notion-export-file-input"]').disabled).toBe(
      false,
    );
  });

  it('never shows stale results when workspace or user changes during an import', async () => {
    const gate = deferred();
    const fake = fakeFetchRecorder({ gateFirstPage: gate.promise });
    let importedCount = 0;
    const onImported = (): void => {
      importedCount += 1;
    };
    act(() => {
      must(root).render(
        h(ImportPanel, {
          workspaceId: 'ws-1',
          subject: 'alice',
          onImported,
          fetchImpl: fake.fetchImpl,
        }),
      );
    });
    act(() =>
      setFiles(query<HTMLInputElement>('[data-testid="notion-export-file-input"]'), [
        new File([sampleZip()], 'export.zip', { type: 'application/zip' }),
      ]),
    );
    act(() => query<HTMLButtonElement>('[data-testid="notion-export-import-button"]').click());
    await flushUntil(
      () => query('[data-testid="notion-export-status"]').getAttribute('data-state') === 'running',
    );

    act(() => {
      must(root).render(
        h(ImportPanel, {
          workspaceId: 'ws-2',
          subject: 'bob',
          onImported,
          fetchImpl: fake.fetchImpl,
        }),
      );
    });
    act(() => gate.resolve());
    await flush(10);

    expect(query('[data-testid="notion-export-status"]').getAttribute('data-state')).toBe('idle');
    expect(host?.querySelector('[data-testid="notion-export-summary"]')).toBeNull();
    expect(host?.querySelector('[data-testid="notion-export-error"]')).toBeNull();
    expect(host?.querySelector('[data-testid="notion-export-selection"]')).toBeNull();
    expect(importedCount).toBe(0);
  });

  it('lists up to 20 warnings with + N more and never counts failed pages as created', async () => {
    const entries: Array<{ path: string; data: string }> = [
      { path: `Only Page ${PAGE_A}.md`, data: 'Body text' },
      ...Array.from({ length: 25 }, (_, i) => ({ path: `../escape-${i}.md`, data: 'bad' })),
    ];
    const zip = buildZip(entries);
    const fake = fakeFetchRecorder({ failPageTitles: new Set(['Only Page']) });
    act(() => {
      must(root).render(
        h(ImportPanel, {
          workspaceId: 'ws-1',
          subject: 'alice',
          onImported: () => {},
          fetchImpl: fake.fetchImpl,
        }),
      );
    });
    act(() =>
      setFiles(query<HTMLInputElement>('[data-testid="notion-export-file-input"]'), [
        new File([zip], 'warn.zip', { type: 'application/zip' }),
      ]),
    );
    act(() => query<HTMLButtonElement>('[data-testid="notion-export-import-button"]').click());
    await flushUntil(() => host?.querySelector('[data-testid="notion-export-summary"]') !== null);

    expect(query('[data-testid="notion-export-pages-created"]').textContent).toBe('0');
    expect(host?.querySelectorAll('[data-testid="notion-export-warnings"] li')).toHaveLength(20);
    expect(query('[data-testid="notion-export-warnings-more"]').textContent).toBe('+ 6 more');
  });

  it('uploads referenced zip attachments and shows Files uploaded in the summary', async () => {
    const fake = fakeFetchRecorder();
    const png = Uint8Array.from(
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64',
      ),
    );
    const zip = buildZip([
      { path: `Pics ${PAGE_A}.md`, data: '# Pics\n\n![cat](cat.png)\n' },
      { path: 'cat.png', data: png },
    ]);
    const fileUploads: Array<{ path: string; name: string | null }> = [];
    const fetchWithFiles: typeof fetch = async (input, init) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(raw, 'http://localhost');
      if (url.pathname === '/v1/file-settings') {
        return new Response(JSON.stringify({ uploads: true, maxBytes: 300_000 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (init?.method === 'POST' && /\/pages\/[^/]+\/files$/.test(url.pathname)) {
        fileUploads.push({
          path: url.pathname,
          name: url.searchParams.get('name'),
        });
        const pageId = url.pathname.split('/')[5] ?? '';
        return new Response(
          JSON.stringify({
            id: `stored-${fileUploads.length}`,
            pageId,
            name: url.searchParams.get('name') ?? 'file',
            type: 'image/png',
            size: png.byteLength,
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      return fake.fetchImpl(input, init);
    };

    act(() => {
      must(root).render(
        h(ImportPanel, {
          workspaceId: 'ws-1',
          subject: 'alice',
          onImported: () => {},
          fetchImpl: fetchWithFiles,
        }),
      );
    });
    act(() =>
      setFiles(query<HTMLInputElement>('[data-testid="notion-export-file-input"]'), [
        new File([zip], 'pics.zip', { type: 'application/zip' }),
      ]),
    );
    act(() => query<HTMLButtonElement>('[data-testid="notion-export-import-button"]').click());
    await flushUntil(() => host?.querySelector('[data-testid="notion-export-summary"]') !== null);

    expect(query('[data-testid="notion-export-files-uploaded"]').textContent).toBe('1');
    expect(query('[data-testid="notion-export-files-skipped"]').textContent).toBe('0');
    expect(host?.querySelector('[data-testid="notion-export-warnings"]')).toBeNull();
    expect(fileUploads).toEqual([{ path: '/v1/workspaces/ws-1/pages/p-1/files', name: 'cat.png' }]);
  });

  it('imports loose .md and .csv files and rejects mixed or unsupported picks before requests', async () => {
    const fake = fakeFetchRecorder();
    act(() => {
      must(root).render(
        h(ImportPanel, {
          workspaceId: 'ws-1',
          subject: 'alice',
          onImported: () => {},
          fetchImpl: fake.fetchImpl,
        }),
      );
    });
    const input = query<HTMLInputElement>('[data-testid="notion-export-file-input"]');
    const button = query<HTMLButtonElement>('[data-testid="notion-export-import-button"]');

    act(() => setFiles(input, [new File(['plain text'], 'notes.txt', { type: 'text/plain' })]));
    act(() => button.click());
    await flush();
    expect(query('[data-testid="notion-export-error"]').textContent).toContain('Unsupported file');
    expect(fake.calls).toHaveLength(0);

    act(() =>
      setFiles(input, [
        new File(['# Loose\n\nLoose body text.'], `Loose ${PAGE_A}.md`, { type: 'text/markdown' }),
        new File([sampleZip()], 'also.zip', { type: 'application/zip' }),
      ]),
    );
    act(() => button.click());
    await flush();
    expect(query('[data-testid="notion-export-error"]').textContent).toContain(
      'one .zip file at a time',
    );
    expect(fake.calls).toHaveLength(0);

    act(() =>
      setFiles(input, [
        new File(['# Loose\n\nLoose body text.'], `Loose ${PAGE_A}.md`, { type: 'text/markdown' }),
        new File(['Name,Score\nOne,1\n'], 'Table.csv', { type: 'text/csv' }),
      ]),
    );
    act(() => button.click());
    await flushUntil(() => host?.querySelector('[data-testid="notion-export-summary"]') !== null);
    expect(query('[data-testid="notion-export-pages-created"]').textContent).toBe('1');
    expect(query('[data-testid="notion-export-databases-created"]').textContent).toBe('1');
    expect(query('[data-testid="notion-export-rows-created"]').textContent).toBe('1');
    const updateCall = must(fake.calls.find((call) => /\/updates$/.test(call.path)));
    expect(typeof updateCall.body['update']).toBe('string');
    expect(String(updateCall.body['update']).length).toBeGreaterThan(4);
  });
});

describe('databaseChanges list refresh notifications', () => {
  it('notifies list subscribers with scope and unsubscribes without touching failure listeners', () => {
    const changes = new DatabaseChanges();
    const seenA: string[] = [];
    const seenB: string[] = [];
    const failures: unknown[] = [];
    changes.subscribe((failure) => failures.push(failure));
    const offA = changes.subscribeListRefresh((scope) =>
      seenA.push(`${scope.workspaceId}:${scope.subject}`),
    );
    const offB = changes.subscribeListRefresh((scope) =>
      seenB.push(`${scope.workspaceId}:${scope.subject}`),
    );

    changes.requestListRefresh({ workspaceId: 'ws-1', subject: 'alice' });
    offA();
    changes.requestListRefresh({ workspaceId: 'ws-2', subject: 'bob' });
    offB();

    expect(seenA).toEqual(['ws-1:alice']);
    expect(seenB).toEqual(['ws-1:alice', 'ws-2:bob']);
    expect(failures).toEqual([]);
  });
});
