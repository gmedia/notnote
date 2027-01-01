// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import type { EditorDocument } from '@notnote/editor';
import { ApiClientError } from '../src/api.js';
import { MAX_UPDATE_BYTES, MAX_UPDATE_PARTS } from '../src/content-changes.js';
import { inspectDocument } from '../src/editor/schema-guard.js';
import { createPageEditor } from '../src/editor/page-editor.js';
import type { MarkdownImportInput } from '../src/import/markdown-files.js';
import {
  MAX_MARKDOWN_FILE_BYTES,
  MAX_MARKDOWN_FILES,
  planMarkdownImport,
} from '../src/import/markdown-files.js';
import { MAX_MARKDOWN_UPDATE_PARTS, runMarkdownImport } from '../src/import/markdown-runner.js';
import type { MarkdownImportTarget } from '../src/import/markdown-runner.js';
import { documentToPageUpdates } from '../src/import/yjs-content.js';
import { decodeBase64 } from '../src/page-content-sync.js';
import { createDoc } from '../src/safe-update.js';
import { stubLayout } from './editor/layout-stub.js';

vi.mock('@notnote/editor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@notnote/editor')>();
  return {
    ...actual,
    markdownToDocument: (markdown: string) => {
      if (markdown.includes('CONVERSION_FAILS')) throw new Error('parser exploded');
      return actual.markdownToDocument(markdown);
    },
  };
});

stubLayout();

const encoder = new TextEncoder();

function file(name: string, text: string): MarkdownImportInput {
  const bytes = encoder.encode(text);
  return { name, size: bytes.byteLength, bytes };
}

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Expected value to be present');
  return value;
}

interface FakeOptions {
  readonly failTitles?: ReadonlySet<string>;
  readonly failUpdateTitles?: ReadonlySet<string>;
  readonly abortAfterCreate?: () => void;
  readonly abortOnUpdate?: () => void;
  readonly searchText?: (pageId: string) => Promise<'refused'>;
}

function createFakeTarget(options: FakeOptions = {}) {
  const pages: Array<{
    readonly id: string;
    readonly title: string;
    readonly parentId: string | null;
  }> = [];
  const docs = new Map<string, Y.Doc>();
  const updates: Array<{ readonly pageId: string; readonly update: string }> = [];
  const searchTexts = new Map<string, string>();
  let seq = 0;

  const target: MarkdownImportTarget = {
    createPage: async (input) => {
      if (options.failTitles?.has(input.title) === true) {
        throw new ApiClientError('Request failed with status 403', 403, 'forbidden');
      }
      seq += 1;
      const id = `page-${seq}`;
      pages.push({ id, title: input.title, parentId: input.parentId });
      docs.set(id, createDoc());
      options.abortAfterCreate?.();
      return { id };
    },
    appendPageUpdate: async (pageId, encodedUpdate) => {
      const page = pages.find((item) => item.id === pageId);
      if (page !== undefined && options.failUpdateTitles?.has(page.title) === true) {
        throw new ApiClientError('Request failed with status 403', 403, 'forbidden');
      }
      options.abortOnUpdate?.();
      Y.applyUpdate(must(docs.get(pageId)), decodeBase64(encodedUpdate));
      updates.push({ pageId, update: encodedUpdate });
    },
    setSearchText: async (pageId, text) => {
      // The text of a page that has no content yet would be wrong.
      if (!updates.some((entry) => entry.pageId === pageId)) {
        throw new Error(`No content was written to ${pageId}`);
      }
      if (options.searchText !== undefined) return options.searchText(pageId);
      searchTexts.set(pageId, text);
      return 'stored';
    },
  };

  return { target, pages, docs, updates, searchTexts };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function viewOf(ydoc: Y.Doc): { text: string; html: string } {
  const copy = createDoc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(ydoc));
  expect(inspectDocument(copy)).toBeNull();
  const host = globalThis.document.createElement('div');
  globalThis.document.body.append(host);
  const editor = createPageEditor({ element: host, doc: copy, editable: true });
  cleanups.push(() => {
    editor.destroy();
    host.remove();
    copy.destroy();
  });
  return { text: editor.getText(), html: editor.getHTML() };
}

describe('runMarkdownImport', () => {
  it('creates pages inside the given parent and writes text through the editor schema', async () => {
    const fake = createFakeTarget();
    const progress: string[] = [];
    const summary = await runMarkdownImport({
      workspaceId: 'ws-1',
      subject: 'alice',
      parentId: 'parent-1',
      files: [
        file('plan.md', '# Plan\n\nHello **bold** text.\n\n- one\n- two\n'),
        file('notes.md', 'Just a paragraph.'),
        file('empty.md', ''),
      ],
      target: fake.target,
      onProgress: (message) => progress.push(message),
    });

    expect(summary.batchError).toBeNull();
    expect(summary.cancelled).toBe(false);
    expect(summary.createdCount).toBe(3);
    expect(summary.refusedCount).toBe(0);
    expect(summary.failedCount).toBe(0);
    expect(fake.pages.map((page) => [page.title, page.parentId])).toEqual([
      ['Plan', 'parent-1'],
      ['notes', 'parent-1'],
      ['empty', 'parent-1'],
    ]);
    expect(summary.firstPageId).toBe('page-1');
    expect(progress).toEqual([
      'Importing 1 of 3: plan.md...',
      'Importing 2 of 3: notes.md...',
      'Importing 3 of 3: empty.md...',
    ]);

    const plan = viewOf(must(fake.docs.get('page-1')));
    expect(plan.text).toContain('Hello bold text.');
    expect(plan.text).toContain('one');
    expect(plan.text).not.toContain('Plan');
    expect(plan.html).toContain('<strong>bold</strong>');
    expect(plan.html).toContain('<li>');
    const notes = viewOf(must(fake.docs.get('page-2')));
    expect(notes.text).toBe('Just a paragraph.');
    expect(fake.updates.some((entry) => entry.pageId === 'page-3')).toBe(false);
    expect(summary.files.map((entry) => entry.status)).toEqual(['created', 'created', 'created']);
    expect(summary.files.map((entry) => entry.message)).toEqual([null, null, null]);
    expect([...fake.searchTexts]).toEqual([
      ['page-1', 'Hello bold text.\none\ntwo'],
      ['page-2', 'Just a paragraph.'],
    ]);
  });

  it('creates every page although the search does not take their text, and says so', async () => {
    const answers: Array<() => Promise<'refused'>> = [
      () => Promise.resolve('refused'),
      () => Promise.reject(new ApiClientError('Down', 503, null)),
    ];
    for (const searchText of answers) {
      const fake = createFakeTarget({ searchText });
      const summary = await runMarkdownImport({
        workspaceId: 'ws-1',
        subject: 'alice',
        parentId: null,
        files: [file('one.md', 'First'), file('two.md', 'Second')],
        target: fake.target,
      });
      expect(summary.createdCount).toBe(2);
      expect(summary.failedCount).toBe(0);
      expect(fake.updates).toHaveLength(2);
      for (const entry of summary.files) expect(entry.message).toContain('the search');
    }
  });

  it('reports refused and failed files per file and continues with the rest', async () => {
    const fake = createFakeTarget({
      failTitles: new Set(['Broken']),
      failUpdateTitles: new Set(['No text']),
    });
    const invalid = new Uint8Array([0xff, 0xfe]);
    const summary = await runMarkdownImport({
      workspaceId: 'ws-1',
      subject: 'alice',
      parentId: null,
      files: [
        file('good.md', '# Good\n\nBody'),
        { name: 'large.md', size: 1_048_577 },
        { name: 'binary.md', size: invalid.byteLength, bytes: invalid },
        file('broken.md', '# Broken\n\nBody'),
        file('no-text.md', '# No text\n\nBody'),
        file('loss.md', '# Loss\n\n$$x$$'),
      ],
      target: fake.target,
    });

    expect(summary.createdCount).toBe(2);
    expect(summary.refusedCount).toBe(2);
    expect(summary.failedCount).toBe(2);
    expect(summary.files.map((entry) => entry.status)).toEqual([
      'created',
      'refused',
      'refused',
      'failed',
      'failed',
      'created',
    ]);
    expect(summary.files[1]?.message).toContain('larger than');
    expect(summary.files[2]?.message).toContain('not UTF-8 text');
    expect(summary.files[3]?.message).toContain('Could not create page "Broken"');
    const failedText = must(summary.files[4]);
    expect(failedText.message).toContain('was created');
    expect(failedText.message).toContain('could not be saved');
    expect(failedText.pageId).not.toBeNull();
    expect(summary.files[5]?.unsupported).toEqual([{ kind: 'equation', count: 1 }]);
    expect(fake.pages.map((page) => page.title)).toEqual(['Good', 'No text', 'Loss']);
  });

  it('refuses more than 50 files before creating anything', async () => {
    const fake = createFakeTarget();
    const files = Array.from({ length: MAX_MARKDOWN_FILES + 1 }, (_, index) =>
      file(`${index}.md`, 'body'),
    );
    const summary = await runMarkdownImport({
      workspaceId: 'ws-1',
      subject: 'alice',
      parentId: null,
      files,
      target: fake.target,
    });
    expect(summary.batchError).toContain('50');
    expect(summary.files).toHaveLength(files.length);
    expect(summary.files.map((entry) => entry.name)).toEqual(files.map((file) => file.name));
    expect(summary.files.every((entry) => entry.status === 'refused')).toBe(true);
    expect(summary.files[0]?.message).toContain('50');
    expect(summary.refusedCount).toBe(files.length);
    expect(summary.createdCount).toBe(0);
    expect(fake.pages).toHaveLength(0);
    expect(fake.updates).toHaveLength(0);
  });

  it('keeps created pages and names them when cancelled', async () => {
    const controller = new AbortController();
    const fake = createFakeTarget({
      abortOnUpdate: () => controller.abort(),
    });
    const summary = await runMarkdownImport({
      workspaceId: 'ws-1',
      subject: 'alice',
      parentId: null,
      files: [
        file('one.md', '# One\n\nFirst body'),
        file('two.md', '# Two\n\nSecond body'),
        file('three.md', '# Three\n\nThird body'),
      ],
      target: fake.target,
      signal: controller.signal,
    });
    expect(summary.cancelled).toBe(true);
    expect(summary.createdCount).toBe(1);
    expect(summary.cancelledCount).toBe(2);
    expect(summary.files.map((entry) => entry.status)).toEqual([
      'created',
      'cancelled',
      'cancelled',
    ]);
    expect(summary.files[0]?.title).toBe('One');
    expect(summary.files[0]?.pageId).toBe('page-1');
    expect(summary.files[0]?.message).toContain('cancelled');
    expect(summary.files[1]?.message).toContain('cancelled');
    expect(fake.pages.map((page) => page.title)).toEqual(['One']);
  });

  it('does not create a page when cancelled before it starts, or continue after a cancelled create', async () => {
    const before = new AbortController();
    before.abort();
    const fake = createFakeTarget();
    const summary = await runMarkdownImport({
      workspaceId: 'ws-1',
      subject: 'alice',
      parentId: null,
      files: [file('one.md', '# One\n\nBody')],
      target: fake.target,
      signal: before.signal,
    });
    expect(summary.cancelled).toBe(true);
    expect(summary.files[0]?.status).toBe('cancelled');
    expect(fake.pages).toHaveLength(0);

    const during = new AbortController();
    const abortingTarget: MarkdownImportTarget = {
      createPage: async (input) => {
        if (input.title === 'Two') {
          during.abort();
          throw new DOMException('Import aborted', 'AbortError');
        }
        return { id: `id-${input.title}` };
      },
      appendPageUpdate: async () => undefined,
    };
    const second = await runMarkdownImport({
      workspaceId: 'ws-1',
      subject: 'alice',
      parentId: null,
      files: [
        file('one.md', '# One\n\nBody'),
        file('two.md', '# Two\n\nBody'),
        file('three.md', 'x'),
      ],
      target: abortingTarget,
      signal: during.signal,
    });
    expect(second.cancelled).toBe(true);
    expect(second.files.map((entry) => entry.status)).toEqual([
      'created',
      'cancelled',
      'cancelled',
    ]);
    expect(second.files[1]?.pageId).toBeNull();
  });

  it('keeps an in-flight create request alive and names its page after cancellation', async () => {
    const controller = new AbortController();
    const createSignals: Array<AbortSignal | null> = [];
    const updateSignals: Array<AbortSignal | null> = [];
    let pageSeq = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const path = new URL(url, 'http://localhost').pathname;
      if (path.endsWith('/pages')) {
        createSignals.push(init?.signal ?? null);
        pageSeq += 1;
        if (pageSeq === 2) controller.abort();
        return new Response(JSON.stringify({ id: `page-${pageSeq}` }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (path.endsWith('/search-text')) return new Response(null, { status: 204 });
      updateSignals.push(init?.signal ?? null);
      return new Response(JSON.stringify({ seq: '1' }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    };
    const summary = await runMarkdownImport({
      workspaceId: 'ws-1',
      subject: 'alice',
      parentId: null,
      files: [
        file('one.md', '# One\n\nBody'),
        file('two.md', '# Two\n\nBody'),
        file('three.md', '# Three\n\nBody'),
      ],
      fetchImpl,
      signal: controller.signal,
    });
    expect(createSignals).toEqual([null, null]);
    expect(updateSignals).toEqual([controller.signal]);
    expect(summary.cancelled).toBe(true);
    expect(summary.createdCount).toBe(2);
    expect(summary.cancelledCount).toBe(1);
    expect(summary.files.map((entry) => entry.status)).toEqual(['created', 'created', 'cancelled']);
    expect(summary.files[1]?.pageId).toBe('page-2');
    expect(summary.files[1]?.title).toBe('Two');
    expect(summary.files[1]?.message).toContain('cancelled');
  });

  it('saves a document that needs more parts than a live edit allows', () => {
    const document: EditorDocument = {
      type: 'doc',
      content: Array.from({ length: 120 }, (_, index) => ({
        type: 'paragraph',
        content: [{ type: 'text', text: `p${index} ${'x'.repeat(200)}` }],
      })),
    };
    expect(
      documentToPageUpdates(document, { maxBytes: 1_024, maxParts: MAX_UPDATE_PARTS }),
    ).toBeNull();
    const parts = documentToPageUpdates(document, {
      maxBytes: 1_024,
      maxParts: MAX_MARKDOWN_UPDATE_PARTS,
    });
    expect(parts).not.toBeNull();
    expect(parts?.length).toBeGreaterThan(MAX_UPDATE_PARTS);
  });

  it('saves an exact 1 MiB plain-text file through updates that fit the API limit', () => {
    const text = 'a'.repeat(MAX_MARKDOWN_FILE_BYTES);
    const bytes = encoder.encode(text);
    const plan = planMarkdownImport([{ name: 'big.md', size: bytes.byteLength, bytes }]);
    const entry = plan.files[0];
    if (entry === undefined || !entry.ok) throw new Error('Expected a ready file');
    const updates = documentToPageUpdates(entry.file.document, {
      maxParts: MAX_MARKDOWN_UPDATE_PARTS,
    });
    expect(updates).not.toBeNull();
    const doc = createDoc();
    for (const update of updates ?? []) {
      const decoded = decodeBase64(update);
      expect(decoded.byteLength).toBeLessThanOrEqual(MAX_UPDATE_BYTES);
      Y.applyUpdate(doc, decoded);
    }
    expect(viewOf(doc).text).toBe(text);
  });

  it('saves a file whose paragraph has more line breaks than one insert call can take', () => {
    const lines = 64_000;
    const text = 'a  \n'.repeat(lines);
    const bytes = encoder.encode(text);
    const plan = planMarkdownImport([{ name: 'breaks.md', size: bytes.byteLength, bytes }]);
    const entry = plan.files[0];
    if (entry === undefined || !entry.ok) throw new Error('Expected a ready file');
    const updates = documentToPageUpdates(entry.file.document, {
      maxParts: MAX_MARKDOWN_UPDATE_PARTS,
    });
    expect(updates).not.toBeNull();
    const doc = createDoc();
    for (const update of updates ?? []) Y.applyUpdate(doc, decodeBase64(update));
    expect(viewOf(doc).text).toBe(Array.from({ length: lines }, () => 'a').join('\n'));
  }, 60_000);

  it('reports a file whose conversion throws as failed and creates the others', async () => {
    const fake = createFakeTarget();
    const summary = await runMarkdownImport({
      workspaceId: 'ws-1',
      subject: 'alice',
      parentId: null,
      files: [file('bad.md', 'CONVERSION_FAILS'), file('good.md', '# Good\n\nBody')],
      target: fake.target,
    });
    expect(summary.createdCount).toBe(1);
    expect(summary.failedCount).toBe(1);
    expect(summary.refusedCount).toBe(0);
    expect(summary.files.map((entry) => entry.status)).toEqual(['failed', 'created']);
    expect(summary.files[0]?.message).toContain('could not be converted');
    expect(summary.files[0]?.message).toContain('parser exploded');
    expect(fake.pages.map((page) => page.title)).toEqual(['Good']);
  });
});
