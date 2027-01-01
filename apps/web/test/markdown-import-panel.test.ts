// @vitest-environment jsdom
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MarkdownImportPanel } from '../src/components/markdown-import-panel.js';
import type { MarkdownImportPanelProps } from '../src/components/markdown-import-panel.js';
import { stubLayout } from './editor/layout-stub.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
stubLayout();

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
  for (let i = 0; i < 200 && !check(); i += 1) await flush(1);
  if (!check()) {
    const status = host?.querySelector('[data-testid="markdown-import-status"]')?.textContent;
    const error = host?.querySelector('[data-testid="markdown-import-error"]')?.textContent;
    throw new Error(`Import did not reach expected state. status=${status} error=${error}`);
  }
}

interface FetchOptions {
  readonly gateTitle?: string;
  readonly gate?: Promise<void>;
  readonly holdUpdateSignal?: boolean;
  readonly failTitle?: string;
  readonly failUpdates?: boolean;
}

function fakeFetch(options: FetchOptions = {}) {
  const calls: Array<{
    readonly method: string;
    readonly path: string;
    readonly title: string;
    readonly parentId: string | null;
  }> = [];
  let pageSeq = 0;
  let gateUsed = false;

  const fetchImpl: typeof fetch = async (input, init) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const path = new URL(raw, 'http://localhost').pathname;
    const method = init?.method ?? 'GET';
    const body =
      typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    const title = typeof body['title'] === 'string' ? body['title'] : '';
    const parentId = typeof body['parentId'] === 'string' ? body['parentId'] : null;
    calls.push({ method, path, title, parentId });
    const json = (status: number, data: unknown) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { 'content-type': 'application/json' },
      });

    if (method === 'POST' && path.endsWith('/pages')) {
      if (options.gate !== undefined && title === options.gateTitle && !gateUsed) {
        gateUsed = true;
        await options.gate;
      }
      if (title === options.failTitle) {
        return json(403, { error: { message: 'Forbidden', code: 'forbidden' } });
      }
      pageSeq += 1;
      return json(201, { id: `page-${pageSeq}`, title, parentId: body['parentId'] ?? null });
    }
    if (method === 'POST' && path.endsWith('/updates')) {
      if (options.failUpdates === true) {
        return json(403, { error: { message: 'Forbidden', code: 'forbidden' } });
      }
      if (options.holdUpdateSignal === true) {
        const signal = init?.signal ?? null;
        await new Promise<void>((resolve, reject) => {
          if (signal?.aborted === true) {
            reject(new DOMException('Aborted', 'AbortError'));
            return;
          }
          const abort = (): void => reject(new DOMException('Aborted', 'AbortError'));
          signal?.addEventListener('abort', abort, { once: true });
        });
      }
      return json(201, { seq: String(pageSeq), createdAt: '2026-01-01T00:00:00.000Z' });
    }
    if (method === 'PUT' && path.endsWith('/search-text'))
      return new Response(null, { status: 204 });
    return json(404, { error: { message: `Unexpected ${method} ${path}` } });
  };

  return { fetchImpl, calls };
}

let host: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  Blob.prototype.arrayBuffer ??= function arrayBuffer(this: Blob): Promise<ArrayBuffer> {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.addEventListener('load', () => resolve(reader.result as ArrayBuffer));
      reader.readAsArrayBuffer(this);
    });
  };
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

function render(props: MarkdownImportPanelProps, target: Root = must(root)): void {
  act(() => {
    target.render(h(MarkdownImportPanel, props));
  });
}

function query<T extends Element>(selector: string): T {
  return must(host?.querySelector<T>(selector) ?? undefined);
}

function setFiles(input: HTMLInputElement, files: readonly File[]): void {
  Object.defineProperty(input, 'files', { value: files, configurable: true });
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

const baseProps = {
  workspaceId: 'ws-1',
  subject: 'alice',
  openPage: null,
  onImported: () => undefined,
  onClose: () => undefined,
};

describe('MarkdownImportPanel', () => {
  it('shows destination, file input and drop zone, and closes', () => {
    let closed = 0;
    render({
      ...baseProps,
      openPage: { id: 'open-1', title: 'Parent' },
      onClose: () => {
        closed += 1;
      },
    });
    expect(query('section[aria-label="Import Markdown"]')).toBeDefined();
    const select = query<HTMLSelectElement>('[data-testid="markdown-import-destination"]');
    expect(select.value).toBe('inside');
    expect([...select.options].map((option) => option.textContent)).toEqual([
      'Inside "Parent"',
      'At the top level',
    ]);
    const input = query<HTMLInputElement>('[data-testid="markdown-import-file-input"]');
    expect(input.accept).toBe('.md');
    expect(input.multiple).toBe(true);
    expect(query('[data-testid="markdown-import-drop"]').textContent).toContain('Drop .md files');
    query<HTMLButtonElement>('button[aria-label="Close Markdown import"]').click();
    expect(closed).toBe(1);
  });

  it('imports chosen files and lists the report for each file', async () => {
    const fake = fakeFetch();
    let imported = 0;
    const storageBefore = Object.keys(globalThis.localStorage).sort();
    render({
      ...baseProps,
      fetchImpl: fake.fetchImpl,
      onImported: () => {
        imported += 1;
      },
    });
    const input = query<HTMLInputElement>('[data-testid="markdown-import-file-input"]');
    act(() => {
      setFiles(input, [
        new File(['# Good\n\nHello **world**'], 'good.md', { type: 'text/markdown' }),
        new File(['# Loss\n\n$$x$$'], 'loss.md', { type: 'text/markdown' }),
      ]);
    });
    await flushUntil(
      () => query('[data-testid="markdown-import-status"]').getAttribute('data-state') === 'done',
    );
    expect(query('[data-testid="markdown-import-status"]').textContent).toContain('2 created');
    const results = [...(host?.querySelectorAll('[data-testid="markdown-import-result"]') ?? [])];
    expect(results).toHaveLength(2);
    expect(results[0]?.getAttribute('data-status')).toBe('created');
    expect(results[0]?.textContent).toContain('Created page "Good"');
    expect(results[1]?.textContent).toContain('equation (1)');
    expect(imported).toBe(1);
    expect(
      fake.calls.filter((call) => call.path.endsWith('/pages')).map((call) => call.title),
    ).toEqual(['Good', 'Loss']);
    expect(Object.keys(globalThis.localStorage).sort()).toEqual(storageBefore);
  });

  it('refuses more than 50 files with a message before any request', async () => {
    const fake = fakeFetch();
    render({ ...baseProps, fetchImpl: fake.fetchImpl });
    const input = query<HTMLInputElement>('[data-testid="markdown-import-file-input"]');
    const files = Array.from(
      { length: 51 },
      (_, index) => new File(['body'], `${index}.md`, { type: 'text/markdown' }),
    );
    act(() => setFiles(input, files));
    await flushUntil(
      () =>
        query('[data-testid="markdown-import-status"]').getAttribute('data-state') === 'refused',
    );
    expect(query('[data-testid="markdown-import-error"]').textContent).toContain('50');
    const results = [...(host?.querySelectorAll('[data-testid="markdown-import-result"]') ?? [])];
    expect(results).toHaveLength(51);
    expect(results.every((item) => item.getAttribute('data-status') === 'refused')).toBe(true);
    expect(fake.calls).toEqual([]);
  });

  it('refreshes the workspace when a page was created before its text save failed', async () => {
    const fake = fakeFetch({ failUpdates: true });
    let imported = 0;
    render({
      ...baseProps,
      fetchImpl: fake.fetchImpl,
      onImported: () => {
        imported += 1;
      },
    });
    const input = query<HTMLInputElement>('[data-testid="markdown-import-file-input"]');
    act(() => {
      setFiles(input, [new File(['# Partial\n\nBody'], 'partial.md', { type: 'text/markdown' })]);
    });
    await flushUntil(
      () => query('[data-testid="markdown-import-status"]').getAttribute('data-state') === 'done',
    );
    const result = query('[data-testid="markdown-import-result"]');
    expect(result.getAttribute('data-status')).toBe('failed');
    expect(result.getAttribute('data-page-id')).toBe('page-1');
    expect(imported).toBe(1);
  });

  it('cancels a running import and keeps the created page in the report', async () => {
    const fake = fakeFetch({ holdUpdateSignal: true });
    let imported = 0;
    render({
      ...baseProps,
      fetchImpl: fake.fetchImpl,
      onImported: () => {
        imported += 1;
      },
    });
    const input = query<HTMLInputElement>('[data-testid="markdown-import-file-input"]');
    act(() => {
      setFiles(input, [
        new File(['# One\n\nBody'], 'one.md', { type: 'text/markdown' }),
        new File(['# Two\n\nBody'], 'two.md', { type: 'text/markdown' }),
      ]);
    });
    await flushUntil(() => fake.calls.some((call) => call.path.endsWith('/updates')));
    act(() => query<HTMLButtonElement>('[data-testid="markdown-import-cancel"]').click());
    await flushUntil(
      () =>
        query('[data-testid="markdown-import-status"]').getAttribute('data-state') === 'cancelled',
    );
    expect(query('[data-testid="markdown-import-status"]').textContent).toContain('cancelled');
    const results = [...(host?.querySelectorAll('[data-testid="markdown-import-result"]') ?? [])];
    expect(results.map((item) => item.getAttribute('data-status'))).toEqual([
      'created',
      'cancelled',
    ]);
    expect(results[0]?.textContent).toContain('Created page "One"');
    expect(imported).toBe(1);
  });

  it('names and refreshes a page whose create finishes after cancel', async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fake = fakeFetch({ gateTitle: 'Slow', gate });
    let imported = 0;
    render({
      ...baseProps,
      fetchImpl: fake.fetchImpl,
      onImported: () => {
        imported += 1;
      },
    });
    const input = query<HTMLInputElement>('[data-testid="markdown-import-file-input"]');
    act(() => {
      setFiles(input, [new File(['# Slow\n\nBody'], 'slow.md', { type: 'text/markdown' })]);
    });
    await flushUntil(() => fake.calls.some((call) => call.path.endsWith('/pages')));
    act(() => query<HTMLButtonElement>('[data-testid="markdown-import-cancel"]').click());
    release();
    await flushUntil(
      () =>
        query('[data-testid="markdown-import-status"]').getAttribute('data-state') === 'cancelled',
    );
    const result = query('[data-testid="markdown-import-result"]');
    expect(result.getAttribute('data-status')).toBe('created');
    expect(result.getAttribute('data-page-id')).toBe('page-1');
    expect(result.textContent).toContain('Created page "Slow"');
    expect(imported).toBe(1);
  });

  it('keeps the page that was open when the import started', async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fake = fakeFetch({ gateTitle: 'Slow', gate });
    render({
      ...baseProps,
      openPage: { id: 'page-a', title: 'Page A' },
      fetchImpl: fake.fetchImpl,
    });
    const input = query<HTMLInputElement>('[data-testid="markdown-import-file-input"]');
    act(() => {
      setFiles(input, [new File(['# Slow\n\nBody'], 'slow.md', { type: 'text/markdown' })]);
    });
    await flushUntil(() => fake.calls.length > 0);
    render({
      ...baseProps,
      openPage: { id: 'page-b', title: 'Page B' },
      fetchImpl: fake.fetchImpl,
    });
    release();
    await flushUntil(
      () => query('[data-testid="markdown-import-status"]').getAttribute('data-state') === 'done',
    );
    expect(fake.calls.find((call) => call.path.endsWith('/pages'))?.parentId).toBe('page-a');
    expect(query('[data-testid="markdown-import-result"]').textContent).toContain('Created page');
  });

  it('ignores a late response after the panel is replaced by another workspace', async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fake = fakeFetch({ gateTitle: 'Slow', gate });
    const importedOld: number[] = [];
    render({
      ...baseProps,
      fetchImpl: fake.fetchImpl,
      onImported: () => importedOld.push(1),
    });
    const input = query<HTMLInputElement>('[data-testid="markdown-import-file-input"]');
    act(() => {
      setFiles(input, [new File(['# Slow\n\nBody'], 'slow.md', { type: 'text/markdown' })]);
    });
    await flushUntil(() => fake.calls.length > 0);
    expect(query('[data-testid="markdown-import-status"]').getAttribute('data-state')).toBe(
      'running',
    );

    const nextHost = globalThis.document.createElement('div');
    globalThis.document.body.append(nextHost);
    const nextRoot = createRoot(nextHost);
    render(
      { ...baseProps, workspaceId: 'ws-2', subject: 'bob', fetchImpl: fake.fetchImpl },
      nextRoot,
    );
    act(() => root?.unmount());
    root = nextRoot;
    const previousHost = host;
    host = nextHost;
    previousHost?.remove();

    release();
    await flush(4);
    expect(importedOld).toEqual([]);
    expect(
      must(host?.querySelector('[data-testid="markdown-import-status"]')).getAttribute(
        'data-state',
      ),
    ).toBe('idle');
    expect(host?.querySelectorAll('[data-testid="markdown-import-result"]')).toHaveLength(0);
  });
});
