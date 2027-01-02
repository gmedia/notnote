import { describe, expect, it } from 'vitest';
import { IMPORT_ISSUE_STEPS } from '@notnote/notion-import';
import type {
  ImportRecord,
  ImportSource,
  ImportTarget,
  NotionBlock,
  NotionObject,
} from '@notnote/notion-import';
import {
  createMemoryCheckpointStore,
  NotionApiImportCancelledError,
  runNotionApiImport,
} from '../src/import/notion-api-runner.js';
import type { NotionApiImportProgress } from '../src/import/notion-api-runner.js';

const PAGE_ID = '0123456789abcdef0123456789abcdef';

const ANNOTATIONS = {
  bold: false,
  italic: false,
  strikethrough: false,
  underline: false,
  code: false,
  color: 'default',
};

function richText(text: string): object {
  return { type: 'text', plain_text: text, href: null, annotations: ANNOTATIONS };
}

const PAGE: NotionObject = {
  object: 'page',
  id: PAGE_ID,
  parent: { type: 'workspace', workspace: true },
  properties: {
    title: { id: 'title', type: 'title', title: [richText('Root page')] },
  },
  icon: null,
  cover: null,
  archived: false,
  in_trash: false,
  last_edited_time: '2026-01-02T03:04:00.000Z',
};

const PARAGRAPH: NotionBlock = {
  object: 'block',
  id: 'block-1',
  type: 'paragraph',
  has_children: false,
  paragraph: { rich_text: [richText('Body text from Notion')] },
};

function fakeSource(calls: string[] = []): ImportSource {
  return {
    search: async () => {
      calls.push('search');
      return [PAGE];
    },
    listBlockChildren: async (blockId) => {
      calls.push(`blocks:${blockId}`);
      return blockId === PAGE_ID ? [PARAGRAPH] : [];
    },
    retrieveDatabase: async () => {
      throw new Error('No database expected');
    },
    queryDatabase: async () => {
      throw new Error('No database expected');
    },
  };
}

interface FakeTarget extends ImportTarget {
  readonly writes: string[];
  firstPageId(): string | null;
  createdPageCount(): number;
  createdDatabaseCount(): number;
  createdRowCount(): number;
}

function fakeTarget(writes: string[] = []): FakeTarget {
  return {
    writes,
    createPage: async (input) => {
      writes.push(`createPage:${input.key}:${input.title}`);
      return { id: 'p-1' };
    },
    createDatabase: async () => {
      writes.push('createDatabase');
      return { id: 'db-1' };
    },
    addProperty: async () => {
      writes.push('addProperty');
      return undefined;
    },
    addRow: async () => {
      writes.push('addRow');
      return { id: 'r-1', pageId: 'rp-1' };
    },
    updateRow: async () => {
      writes.push('updateRow');
      return undefined;
    },
    writePageDocument: async ({ pageId, document }) => {
      writes.push(`writePageDocument:${pageId}:${String(document.content.length)}`);
      return undefined;
    },
    urlOf: (object) => `http://localhost/?view=${object.kind}&id=${object.id}`,
    firstPageId: () => 'p-1',
    createdPageCount: () => 1,
    createdDatabaseCount: () => 0,
    createdRowCount: () => 0,
  };
}

describe('createMemoryCheckpointStore', () => {
  it('replaces a record with the same object key and pass', async () => {
    const store = createMemoryCheckpointStore();
    await store.save({ objectKey: 'a', pass: 1, contentHash: 'one' });
    await store.save({ objectKey: 'b', pass: 1, contentHash: 'two' });
    await store.save({ objectKey: 'a', pass: 1, contentHash: 'three' });
    const records = await store.load();
    expect(records).toHaveLength(2);
    expect(records.find((record) => record.objectKey === 'a')?.contentHash).toBe('three');
    expect(records.find((record) => record.objectKey === 'b')?.contentHash).toBe('two');
  });
});

describe('runNotionApiImport', () => {
  it('runs the import, maps progress and saves checkpoints', async () => {
    const sourceCalls: string[] = [];
    const writes: string[] = [];
    const progress: NotionApiImportProgress[] = [];
    const checkpoints = createMemoryCheckpointStore();
    const result = await runNotionApiImport({
      workspaceId: 'ws-1',
      subject: 'alice',
      token: 'secret_token_123456',
      source: fakeSource(sourceCalls),
      target: fakeTarget(writes),
      checkpoints,
      onProgress: (update) => progress.push(update),
      clock: () => Date.parse('2026-02-03T04:05:06.000Z'),
    });

    expect(result.firstPageId).toBe('p-1');
    expect(result.counts.pagesImported).toBe(1);
    expect(result.counts.pagesTotal).toBe(1);
    expect(result.counts.blocksNative).toBe(1);
    expect(result.counts.blocksTotal).toBe(1);
    expect(result.counts.blocksPlaceholder).toBe(0);
    expect(result.counts.pagesCreated).toBe(1);
    expect(result.result.report.generatedAt).toBe('2026-02-03T04:05:06.000Z');
    expect(sourceCalls).toEqual(['search', `blocks:${PAGE_ID}`]);
    expect(writes).toEqual([
      'createPage:0123456789abcdef0123456789abcdef:Root page',
      'writePageDocument:p-1:1',
    ]);

    expect(progress.length).toBeGreaterThan(0);
    expect(progress.every((update) => IMPORT_ISSUE_STEPS.includes(update.step))).toBe(true);
    const messages = progress.map((update) => update.message);
    expect(messages).toContain('Importing pages and databases: 0 of 1');
    expect(messages).toContain('Importing pages and databases: 1 of 1');
    expect(messages).toContain('Importing page contents: 0 of 1');
    expect(messages).toContain('Importing page contents: 1 of 1');
    expect(progress.find((update) => update.step === 'contents')?.pass).toBe(2);

    const records = await checkpoints.load();
    const created = records.find((record) => record.pass === 1);
    expect(created?.created?.id).toBe('p-1');
    const contents = records.find((record) => record.pass === 2);
    expect(contents?.contents?.blocksTotal).toBe(1);
    expect(records.every((record: ImportRecord) => record.contentHash !== '')).toBe(true);
  });

  it('rejects with a cancelled error when aborted while a write is running', async () => {
    let releaseCreate: () => void = () => undefined;
    let startedCreate: () => void = () => undefined;
    const createStarted = new Promise<void>((resolve) => {
      startedCreate = resolve;
    });
    const writes: string[] = [];
    const base = fakeTarget(writes);
    const target: FakeTarget = {
      ...base,
      createPage: async () => {
        writes.push('createPage:start');
        startedCreate();
        await new Promise<void>((resolve) => {
          releaseCreate = resolve;
        });
        writes.push('createPage:done');
        return { id: 'p-1' };
      },
    };
    const controller = new AbortController();
    const running = runNotionApiImport({
      workspaceId: 'ws-1',
      subject: 'alice',
      token: 'secret_token_123456',
      source: fakeSource(),
      target,
      signal: controller.signal,
    });
    await createStarted;
    controller.abort();
    releaseCreate();
    const failure: unknown = await running.then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(NotionApiImportCancelledError);
    expect((failure as Error).message).toBe('Import cancelled');
    expect(writes).toEqual(['createPage:start', 'createPage:done']);
    expect(writes.some((write) => write.startsWith('writePageDocument'))).toBe(false);
  });

  it('rejects before any request when the signal is already aborted', async () => {
    const calls: string[] = [];
    const controller = new AbortController();
    controller.abort();
    const failure: unknown = await runNotionApiImport({
      workspaceId: 'ws-1',
      subject: 'alice',
      token: 'secret_token_123456',
      source: fakeSource(calls),
      target: fakeTarget(),
      signal: controller.signal,
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(NotionApiImportCancelledError);
    expect(calls).toHaveLength(0);
  });

  it('rejects an invalid root page input with a clear message', async () => {
    await expect(
      runNotionApiImport({
        workspaceId: 'ws-1',
        subject: 'alice',
        token: 'secret_token_123456',
        rootPageId: 'not-a-page',
        source: fakeSource(),
        target: fakeTarget(),
      }),
    ).rejects.toThrow(/Notion page link or 32-character page ID/);
  });
});
