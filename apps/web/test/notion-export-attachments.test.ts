// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { detectImageType } from '@notnote/shared';
import { ApiClientError } from '../src/api.js';
import { SchemaGuard, inspectDocument } from '../src/editor/schema-guard.js';
import { documentSchema } from '../src/editor/schema.js';
import { createPageEditor } from '../src/editor/page-editor.js';
import { decodeBase64 } from '../src/page-content-sync.js';
import { createDoc } from '../src/safe-update.js';
import {
  attachmentBlockType,
  createAttachmentIndex,
  resolveAttachment,
} from '../src/import/attachment-paths.js';
import { exportFilesFromZipBytes } from '../src/import/input-files.js';
import { planMarkdownExport } from '../src/import/plan-markdown-export.js';
import type { MarkdownExportFile } from '../src/import/plan-markdown-export.js';
import { runNotionExportImport } from '../src/import/runner.js';
import type { NotionExportTarget } from '../src/import/http-target.js';
import type { ImportFileUploader } from '../src/import/upload-attachments.js';
import { readZipEntries } from '../src/import/zip.js';
import { stubLayout } from './editor/layout-stub.js';
import { buildZip } from './helpers/zip-fixture.js';

stubLayout();

const PAGE_A = '0123456789abcdef0123456789abcdef';
const PAGE_B = '11111111111111111111111111111111';
const DB_ID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const R1 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

const PNG_1PX = Uint8Array.from(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  ),
);
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 1, 2]);
const GIF = Uint8Array.from(Buffer.from('GIF89a', 'ascii'));
const WEBP = Uint8Array.from(Buffer.from('RIFF\x01\x02\x03\x04WEBPVP8 ', 'latin1'));
const AVIF = Uint8Array.from(Buffer.from('\x00\x00\x00\x1cftypavif\x00\x00\x00\x00mif1', 'latin1'));
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" onload="x()"></svg>');
const PDF = new TextEncoder().encode('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n');

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Expected value to be present');
  return value;
}

interface StoredBlock {
  readonly type: string;
  readonly attrs: Record<string, unknown>;
  readonly text?: string;
}

interface JsonViewNode {
  readonly type?: string;
  readonly attrs?: Record<string, unknown>;
  readonly content?: JsonViewNode[];
}

function collectBlocks(doc: Y.Doc): {
  blocks: StoredBlock[];
  text: string;
  xml: string;
  close: () => void;
} {
  const copy = createDoc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  const element = globalThis.document.createElement('div');
  globalThis.document.body.append(element);
  const editor = createPageEditor({ element, doc: copy, editable: true });
  const blocks: StoredBlock[] = [];
  const visit = (node: JsonViewNode): void => {
    if (node.type !== undefined && node.type !== 'doc' && node.type !== 'text') {
      blocks.push({ type: node.type, attrs: node.attrs ?? {} });
    }
    for (const child of node.content ?? []) visit(child);
  };
  const json = editor.getJSON();
  visit(json);
  documentSchema().nodeFromJSON(json).check();
  return {
    blocks,
    text: editor.getText(),
    xml: copy.getXmlFragment('content').toString(),
    close: () => {
      editor.destroy();
      element.remove();
      copy.destroy();
    },
  };
}

describe('binary zip reading and classification', () => {
  it('keeps binary bytes from zip entries through exportFilesFromZipBytes', async () => {
    const zip = buildZip([
      { path: 'Folder/cat pic.png', data: PNG_1PX, method: 8 },
      { path: 'docs/manual.pdf', data: PDF, method: 0 },
      { path: `Page ${PAGE_A}.md`, data: '# Page\n\n![cat](Folder/cat%20pic.png)' },
    ]);
    const files = await exportFilesFromZipBytes(zip);
    const image = must(files.find((f) => f.path === 'Folder/cat pic.png'));
    const pdf = must(files.find((f) => f.path === 'docs/manual.pdf'));
    const md = must(files.find((f) => f.path.endsWith('.md')));
    expect('data' in image && image.data).toBeInstanceOf(Uint8Array);
    expect('data' in image && image.data?.byteLength).toBe(PNG_1PX.byteLength);
    expect(
      'data' in image && image.data && Buffer.from(image.data).equals(Buffer.from(PNG_1PX)),
    ).toBe(true);
    expect('data' in pdf && pdf.size).toBe(PDF.byteLength);
    expect('text' in md && md.text).toContain('![cat]');
  });

  it('still refuses encrypted, oversize and damaged binary zip entries', async () => {
    await expect(
      readZipEntries(buildZip([{ path: 'cat.png', data: PNG_1PX, flags: 1 }])),
    ).rejects.toThrow(/encrypt/i);
    await expect(
      readZipEntries(buildZip([{ path: 'cat.png', data: PNG_1PX, method: 8 }]), {
        maxEntryBytes: 32,
      }),
    ).rejects.toThrow(/larger than/i);
    await expect(
      readZipEntries(buildZip([{ path: 'cat.png', data: PNG_1PX }]), { maxTotalBytes: 16 }),
    ).rejects.toThrow(/uncompressed/i);

    const damaged = Buffer.from(buildZip([{ path: 'cat.png', data: PNG_1PX }]));
    const cd = damaged.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    damaged[cd] = 0x00;
    await expect(readZipEntries(damaged)).rejects.toThrow(/central directory/i);
  });

  it('classifies image bytes by signature and never treats SVG as an image', () => {
    for (const bytes of [PNG_1PX, JPEG, GIF, WEBP, AVIF])
      expect(attachmentBlockType(bytes)).toBe('image');
    expect(attachmentBlockType(SVG)).toBe('file');
    expect(attachmentBlockType(PDF)).toBe('file');
    expect(detectImageType(SVG.subarray(0, 64))).toBeNull();
  });
});

describe('resolveAttachment path matching', () => {
  const assets = [
    { path: 'Folder/image one.png', bytes: PNG_1PX },
    { path: 'Docs/img/shared.png', bytes: PNG_1PX },
    { path: 'root-pic.png', bytes: PNG_1PX },
    { path: 'a/logo.png', bytes: PNG_1PX },
    { path: 'b/logo.png', bytes: PNG_1PX },
    { path: 'docs/Guide cat.pdf', bytes: PDF },
  ];
  const index = createAttachmentIndex(assets);

  it('resolves %20 relative to page folder first, then export root, handling ../ and fragments', () => {
    const from = 'Folder/Page.md';
    expect(resolveAttachment(index, 'image%20one.png', from)).toMatchObject({
      kind: 'ready',
      asset: { path: 'Folder/image one.png' },
    });
    expect(resolveAttachment(index, 'root-pic.png', from)).toMatchObject({
      kind: 'ready',
      asset: { path: 'root-pic.png' },
    });
    expect(resolveAttachment(index, '../docs/Guide%20cat.pdf', from)).toMatchObject({
      kind: 'ready',
      asset: { path: 'docs/Guide cat.pdf' },
    });
    expect(
      resolveAttachment(index, '../Docs/img/shared.png?x=1#part', 'Docs/Page.md'),
    ).toMatchObject({
      kind: 'ready',
      asset: { path: 'Docs/img/shared.png' },
    });
    expect(resolveAttachment(index, './image%20one.png', from)).toMatchObject({
      kind: 'ready',
      asset: { path: 'Folder/image one.png' },
    });
  });

  it('prefers page folder over duplicate basenames and flags ambiguous basename fallback', () => {
    expect(resolveAttachment(index, 'logo.png', 'a/Page.md')).toMatchObject({
      kind: 'ready',
      asset: { path: 'a/logo.png' },
    });
    const ambiguous = resolveAttachment(index, 'logo.png', 'elsewhere/Page.md');
    expect(ambiguous.kind).toBe('ambiguous');
    if (ambiguous.kind === 'ambiguous') {
      expect(ambiguous.candidates).toEqual(['a/logo.png', 'b/logo.png']);
    }
    // Unique basename fallback works even when the folder part is wrong.
    expect(
      resolveAttachment(index, 'missing-folder/Guide%20cat.pdf', 'Folder/Page.md'),
    ).toMatchObject({
      kind: 'ready',
      asset: { path: 'docs/Guide cat.pdf' },
    });
  });

  it('compares decoded paths case-sensitively and ignores web, data and empty addresses', () => {
    expect(resolveAttachment(index, 'Folder/IMAGE%20ONE.png', 'Folder/Page.md').kind).toBe('other');
    expect(resolveAttachment(index, 'folder/image%20one.png', 'Folder/Page.md').kind).toBe('ready');
    expect(
      resolveAttachment(index, 'https://example.com/image%20one.png', 'Folder/Page.md').kind,
    ).toBe('other');
    expect(resolveAttachment(index, '//example.com/a/logo.png', 'Folder/Page.md').kind).toBe(
      'other',
    );
    expect(resolveAttachment(index, '#section', 'Folder/Page.md').kind).toBe('other');
    expect(resolveAttachment(index, '', 'Folder/Page.md').kind).toBe('other');
  });

  it('matches Unicode NFC links against NFC paths', () => {
    const unicodeIndex = createAttachmentIndex([{ path: 'img/café.png', bytes: PNG_1PX }]);
    expect(resolveAttachment(unicodeIndex, 'img/caf%C3%A9.png', 'Page.md').kind).toBe('ready');
    const nfdLink = `img/caf\u0065\u0301.png`;
    expect(resolveAttachment(unicodeIndex, nfdLink, 'Page.md').kind).toBe('ready');
  });
});

describe('planMarkdownExport attachment references', () => {
  it('records image and non-image references per page and turns SVG into a file placeholder', () => {
    const plan = planMarkdownExport([
      {
        path: `Page ${PAGE_A}.md`,
        text: [
          '# Page',
          '',
          '![A cat](Folder/cat%20pic.png)',
          '',
          'Before [the manual](docs/manual.pdf) after.',
          '',
          '![vector](img/icon.svg)',
        ].join('\n'),
      },
      { path: 'Folder/cat pic.png', size: PNG_1PX.byteLength, data: PNG_1PX },
      { path: 'docs/manual.pdf', size: PDF.byteLength, data: PDF },
      { path: 'img/icon.svg', size: SVG.byteLength, data: SVG },
    ]);
    const page = must(plan.pages.find((p) => p.id === PAGE_A));
    expect(page.attachments.map((a) => a.path)).toEqual([
      'Folder/cat pic.png',
      'docs/manual.pdf',
      'img/icon.svg',
    ]);
    expect(page.attachments.map((a) => a.blockType)).toEqual(['image', 'file', 'file']);
    expect(page.attachments[0]?.alt).toBe('A cat');
    const types = page.document.content.map((n) => n.type);
    expect(types).toEqual(['image', 'paragraph', 'file', 'paragraph', 'file']);
    expect(plan.losses.filter((l) => l.reason === 'file_not_imported')).toEqual([]);
  });

  it('records row page body attachment references separately from normal pages', () => {
    const plan = planMarkdownExport([
      { path: `Tasks ${DB_ID}.csv`, text: 'Name,Status\nAlpha,Done\n' },
      {
        path: `Tasks ${DB_ID}/Alpha ${R1}.md`,
        text: '# Alpha\n\nStatus: Done\n\n![row image](../row-cat.png)\n',
      },
      { path: 'row-cat.png', size: PNG_1PX.byteLength, data: PNG_1PX },
    ]);
    const row = must(plan.databases[0]?.rows[0]);
    expect(row.page).not.toBeNull();
    expect(row.page?.attachments).toHaveLength(1);
    expect(row.page?.attachments[0]).toMatchObject({ path: 'row-cat.png', blockType: 'image' });
    expect(plan.pages).toHaveLength(0);
  });

  it('leaves ambiguous attachment links as plain text with a loss and no placeholder', () => {
    const plan = planMarkdownExport([
      { path: `P ${PAGE_A}.md`, text: 'Look at [dup](logo.png) here and ![img](logo.png)' },
      { path: 'one/logo.png', size: PNG_1PX.byteLength, data: PNG_1PX },
      { path: 'two/logo.png', size: PNG_1PX.byteLength, data: PNG_1PX },
    ]);
    const page = must(plan.pages[0]);
    expect(page.attachments).toEqual([]);
    expect(plan.losses.some((l) => l.reason === 'attachment_ambiguous' && l.id === PAGE_A)).toBe(
      true,
    );
    const view = JSON.stringify(page.document);
    expect(view).not.toContain('import-attachment:');
    expect(view).not.toContain('"image"');
  });
});

function createFakeTarget() {
  const pages: Array<{ id: string; title: string; parentId: string | null }> = [];
  const rows: Array<{ id: string; pageId: string; title: string }> = [];
  const docs = new Map<string, Y.Doc>();
  const updateCalls: string[] = [];
  let seq = 0;

  const searchTexts = new Map<string, string>();
  const docFor = (pageId: string): Y.Doc => {
    let doc = docs.get(pageId);
    if (doc === undefined) {
      doc = createDoc();
      docs.set(pageId, doc);
    }
    return doc;
  };

  const target: NotionExportTarget = {
    createPage: ({ title, parentId }) => {
      seq += 1;
      const created = { id: `page-${seq}`, title, parentId };
      pages.push(created);
      docFor(created.id);
      return Promise.resolve({ id: created.id });
    },
    createDatabase: ({ title }) => {
      seq += 1;
      return Promise.resolve({ id: `db-${seq}`, dataSourceId: `ds-${seq}` });
    },
    addRow: (_dataSourceId, values) => {
      seq += 1;
      const created = {
        id: `row-${seq}`,
        pageId: `row-page-${seq}`,
        title: typeof values['Name'] === 'string' ? values['Name'] : '',
      };
      rows.push(created);
      docFor(created.pageId);
      return Promise.resolve({ id: created.id, pageId: created.pageId });
    },
    appendPageUpdate: (pageId, encoded) => {
      Y.applyUpdate(docFor(pageId), decodeBase64(encoded));
      updateCalls.push(pageId);
      return Promise.resolve();
    },
    setSearchText: (pageId, text) => {
      searchTexts.set(pageId, text);
      return Promise.resolve('stored');
    },
  };
  return { target, pages, rows, docs, updateCalls, searchTexts };
}

interface FakeUploaderOptions {
  readonly uploadsEnabled?: boolean;
  readonly maxBytes?: number;
  readonly failNames?: ReadonlySet<string>;
  readonly settingsReject?: boolean;
  readonly failStatus?: number;
  readonly failCode?: string;
  readonly onUpload?: (count: number) => void;
}

function createFakeUploader(options: FakeUploaderOptions = {}) {
  const uploads: Array<{ pageId: string; name: string; bytes: Uint8Array; signal?: AbortSignal }> =
    [];
  let seq = 0;
  let settingsCalls = 0;
  const uploader: ImportFileUploader = {
    settings: () => {
      settingsCalls += 1;
      if (options.settingsReject === true) {
        return Promise.reject(new Error('settings offline'));
      }
      return Promise.resolve({
        uploads: options.uploadsEnabled ?? true,
        maxBytes: options.maxBytes ?? 20 * 1024 * 1024,
      });
    },
    upload: (pageId, data, name, signal) => {
      if (signal?.aborted === true) {
        return Promise.reject(new DOMException('Aborted', 'AbortError'));
      }
      uploads.push({ pageId, name, bytes: data, ...(signal === undefined ? {} : { signal }) });
      options.onUpload?.(uploads.length);
      if (options.failNames?.has(name) === true) {
        const status = options.failStatus ?? 503;
        const code = options.failCode ?? 'storage_unavailable';
        return Promise.reject(new ApiClientError('Upload refused by server', status, code));
      }
      seq += 1;
      return Promise.resolve({
        id: `stored-file-${seq}`,
        pageId,
        name,
        type: detectImageType(data.subarray(0, 64)) ?? 'application/octet-stream',
        size: data.byteLength,
      });
    },
  };
  return { uploader, uploads, settingsCount: () => settingsCalls };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanups.splice(0)) close();
});

describe('runNotionExportImport attachments', () => {
  it('uploads images and files to the owning page and writes valid stored blocks in Yjs', async () => {
    const fake = createFakeTarget();
    const up = createFakeUploader();
    const zipFiles = await exportFilesFromZipBytes(
      buildZip([
        {
          path: `Cats ${PAGE_A}.md`,
          data: [
            '# Cats',
            '',
            '![A cat](pics/cat.png)',
            '',
            '![Again](pics/cat.png)',
            '',
            'See [the manual](docs/manual%20v2.pdf) attached.',
          ].join('\n'),
        },
        { path: 'pics/cat.png', data: PNG_1PX },
        { path: 'docs/manual v2.pdf', data: PDF },
      ]),
    );

    const summary = await runNotionExportImport({
      workspaceId: 'ws-1',
      subject: 'alice',
      files: zipFiles,
      target: fake.target,
      fileUploader: up.uploader,
    });

    expect(summary.pagesCreated).toBe(1);
    expect(summary.filesUploaded).toBe(2);
    expect(summary.filesSkipped).toBe(0);
    expect(summary.warnings).toEqual([]);
    const created = must(fake.pages[0]);
    // Two image blocks share one upload on this page; one PDF upload.
    expect(up.uploads).toHaveLength(2);
    expect(up.uploads.every((u) => u.pageId === created.id)).toBe(true);

    const ydoc = must(fake.docs.get(created.id));
    expect(inspectDocument(ydoc)).toBeNull();
    const guarded = createDoc();
    let incompatible: unknown = null;
    const guard = new SchemaGuard(guarded, (reason) => {
      incompatible = reason;
    });
    Y.applyUpdate(guarded, Y.encodeStateAsUpdate(ydoc));
    guard.stop();
    guarded.destroy();
    expect(incompatible).toBeNull();

    const view = collectBlocks(ydoc);
    cleanups.push(view.close);
    const images = view.blocks.filter((b) => b.type === 'image');
    const files = view.blocks.filter((b) => b.type === 'file');
    expect(images).toHaveLength(2);
    expect(files).toHaveLength(1);
    const imageFileId = images[0]?.attrs['fileId'];
    expect(typeof imageFileId).toBe('string');
    expect(images.map((image) => image.attrs['alt'])).toEqual(['A cat', 'Again']);
    for (const image of images) {
      expect(image.attrs['fileId']).toBe(imageFileId);
      expect(image.attrs['pageId']).toBe(created.id);
      expect(image.attrs['uploadId']).toBeNull();
      expect(image.attrs['src']).toBeNull();
    }
    expect(files[0]?.attrs).toMatchObject({
      pageId: created.id,
      name: 'manual v2.pdf',
      size: PDF.byteLength,
      url: null,
      uploadId: null,
    });
    expect(typeof files[0]?.attrs['fileId']).toBe('string');
    expect(view.text).toContain('See');
    expect(view.text).toContain('attached.');
    expect(view.xml).not.toContain('import-attachment:');
  });

  it('uploads a zip binary separately for each page that shows it', async () => {
    const fake = createFakeTarget();
    const up = createFakeUploader();
    const summary = await runNotionExportImport({
      workspaceId: 'ws-1',
      subject: 'alice',
      files: [
        { path: `One ${PAGE_A}.md`, text: '![cat](cat.png)' },
        { path: `Two ${PAGE_B}.md`, text: '![cat](cat.png)' },
        { path: 'cat.png', size: PNG_1PX.byteLength, data: PNG_1PX },
      ],
      target: fake.target,
      fileUploader: up.uploader,
    });
    expect(summary.filesUploaded).toBe(2);
    expect(up.uploads.map((u) => u.pageId).sort()).toEqual(fake.pages.map((p) => p.id).sort());
    for (const page of fake.pages) {
      const ydoc = must(fake.docs.get(page.id));
      expect(inspectDocument(ydoc)).toBeNull();
      const view = collectBlocks(ydoc);
      cleanups.push(view.close);
      const image = must(view.blocks.find((b) => b.type === 'image'));
      expect(image.attrs['pageId']).toBe(page.id);
    }
    const [first, second] = fake.pages;
    const v1 = collectBlocks(must(fake.docs.get(must(first).id)));
    const v2 = collectBlocks(must(fake.docs.get(must(second).id)));
    cleanups.push(v1.close, v2.close);
    const id1 = must(v1.blocks.find((b) => b.type === 'image')).attrs['fileId'];
    const id2 = must(v2.blocks.find((b) => b.type === 'image')).attrs['fileId'];
    expect(id1).not.toBe(id2);
  });

  it('uploads row page body attachments to the row page ID, not the row or database ID', async () => {
    const fake = createFakeTarget();
    const up = createFakeUploader();
    const summary = await runNotionExportImport({
      workspaceId: 'ws-1',
      subject: 'alice',
      files: [
        { path: `Tasks ${DB_ID}.csv`, text: 'Name,Status\nAlpha,Done\n' },
        {
          path: `Tasks ${DB_ID}/Alpha ${R1}.md`,
          text: '# Alpha\n\nStatus: Done\n\n![pic](row.png)\n',
        },
        { path: 'row.png', size: PNG_1PX.byteLength, data: PNG_1PX },
      ],
      target: fake.target,
      fileUploader: up.uploader,
    });
    expect(summary.rowsCreated).toBe(1);
    expect(summary.filesUploaded).toBe(1);
    const row = must(fake.rows[0]);
    expect(up.uploads[0]?.pageId).toBe(row.pageId);
    const ydoc = must(fake.docs.get(row.pageId));
    expect(inspectDocument(ydoc)).toBeNull();
    const view = collectBlocks(ydoc);
    cleanups.push(view.close);
    expect(must(view.blocks.find((b) => b.type === 'image')).attrs['pageId']).toBe(row.pageId);
    expect(view.text).not.toContain('Status: Done');
  });

  it('keeps a failed attachment as text with a page warning and imports the rest of the page', async () => {
    const fake = createFakeTarget();
    const up = createFakeUploader({ failNames: new Set(['bad.pdf']) });
    const summary = await runNotionExportImport({
      workspaceId: 'ws-1',
      subject: 'alice',
      files: [
        {
          path: `Mixed ${PAGE_A}.md`,
          text: '# Mixed\n\nIntro text.\n\n![ok](good.png)\n\n[manual](bad.pdf)\n',
        },
        { path: 'good.png', size: PNG_1PX.byteLength, data: PNG_1PX },
        { path: 'bad.pdf', size: PDF.byteLength, data: PDF },
      ],
      target: fake.target,
      fileUploader: up.uploader,
    });
    expect(summary.pagesCreated).toBe(1);
    expect(summary.filesUploaded).toBe(1);
    expect(summary.filesSkipped).toBe(1);
    const page = must(fake.pages[0]);
    expect(fake.updateCalls).toContain(page.id);
    expect(
      summary.warnings.some(
        (w) => w.includes('bad.pdf') && w.includes('Mixed') && w.includes('could not be uploaded'),
      ),
    ).toBe(true);

    const ydoc = must(fake.docs.get(page.id));
    expect(inspectDocument(ydoc)).toBeNull();
    const view = collectBlocks(ydoc);
    cleanups.push(view.close);
    expect(view.blocks.filter((b) => b.type === 'image')).toHaveLength(1);
    expect(view.blocks.filter((b) => b.type === 'file')).toHaveLength(0);
    expect(view.text).toContain('bad.pdf');
    expect(view.text).toContain('Intro text.');
    expect(view.xml).not.toContain('import-attachment:');
  });

  it('skips files above the server maxBytes with one warning per file and keeps the page', async () => {
    const fake = createFakeTarget();
    const bigPdf = new Uint8Array(2_000).fill(65);
    const up = createFakeUploader({ maxBytes: 1_000 });
    const summary = await runNotionExportImport({
      workspaceId: 'ws-1',
      subject: 'alice',
      files: [
        { path: `Limits ${PAGE_A}.md`, text: '[big](big.pdf)\n\n![small](small.png)' },
        { path: 'big.pdf', size: bigPdf.byteLength, data: bigPdf },
        { path: 'small.png', size: PNG_1PX.byteLength, data: PNG_1PX },
      ],
      target: fake.target,
      fileUploader: up.uploader,
    });
    expect(up.uploads.map((u) => u.name)).toEqual(['small.png']);
    expect(summary.filesUploaded).toBe(1);
    expect(summary.filesSkipped).toBe(1);
    expect(summary.warnings.filter((w) => w.includes('big.pdf'))).toHaveLength(1);
    expect(summary.warnings.some((w) => w.includes('bigger') || w.includes('larger than'))).toBe(
      true,
    );
    const view = collectBlocks(must(fake.docs.get(must(fake.pages[0]).id)));
    cleanups.push(view.close);
    expect(view.blocks.filter((b) => b.type === 'file')).toHaveLength(0);
    expect(view.blocks.filter((b) => b.type === 'image')).toHaveLength(1);
  });

  it('warns once overall when file storage is not configured and leaves all attachments as text', async () => {
    const fake = createFakeTarget();
    const up = createFakeUploader({ uploadsEnabled: false });
    const summary = await runNotionExportImport({
      workspaceId: 'ws-1',
      subject: 'alice',
      files: [
        { path: `NoStore ${PAGE_A}.md`, text: '![a](a.png)\n\n![b](b.png)\n\nBody stays.' },
        { path: 'a.png', size: PNG_1PX.byteLength, data: PNG_1PX },
        { path: 'b.png', size: PNG_1PX.byteLength, data: PNG_1PX },
      ],
      target: fake.target,
      fileUploader: up.uploader,
    });
    expect(up.uploads).toHaveLength(0);
    expect(summary.filesUploaded).toBe(0);
    expect(summary.filesSkipped).toBe(2);
    expect(summary.warnings.filter((w) => w.includes('storage is not configured'))).toHaveLength(1);
    const view = collectBlocks(must(fake.docs.get(must(fake.pages[0]).id)));
    cleanups.push(view.close);
    expect(view.blocks.filter((b) => b.type === 'image')).toHaveLength(0);
    expect(view.text).toContain('Body stays.');
    expect(view.xml).not.toContain('import-attachment:');
  });

  it('handles a 501 storage_not_configured answer on upload once overall and keeps importing text', async () => {
    const fake = createFakeTarget();
    const up = createFakeUploader({
      settingsReject: true,
      failNames: new Set(['a.png', 'b.png']),
      failStatus: 501,
      failCode: 'storage_not_configured',
    });
    const summary = await runNotionExportImport({
      workspaceId: 'ws-1',
      subject: 'alice',
      files: [
        { path: `NoStore ${PAGE_A}.md`, text: '![a](a.png)\n\n![b](b.png)\n\nText survives.' },
        { path: 'a.png', size: PNG_1PX.byteLength, data: PNG_1PX },
        { path: 'b.png', size: PNG_1PX.byteLength, data: PNG_1PX },
      ],
      target: fake.target,
      fileUploader: up.uploader,
    });
    expect(up.uploads.length).toBe(1);
    expect(summary.warnings.filter((w) => w.includes('storage is not configured'))).toHaveLength(1);
    expect(summary.pagesCreated).toBe(1);
    const view = collectBlocks(must(fake.docs.get(must(fake.pages[0]).id)));
    cleanups.push(view.close);
    expect(view.text).toContain('Text survives.');
    expect(view.blocks.filter((b) => b.type === 'image')).toHaveLength(0);
  });

  it('respects AbortSignal during attachment uploads without writing partial bodies', async () => {
    const fake = createFakeTarget();
    const controller = new AbortController();
    const up = createFakeUploader({
      onUpload: () => {
        controller.abort();
      },
    });
    await expect(
      runNotionExportImport({
        workspaceId: 'ws-1',
        subject: 'alice',
        files: [
          { path: `Abort ${PAGE_A}.md`, text: '![a](a.png)\n\n![b](b.png)' },
          { path: 'a.png', size: PNG_1PX.byteLength, data: PNG_1PX },
          { path: 'b.png', size: PNG_1PX.byteLength, data: PNG_1PX },
        ],
        target: fake.target,
        fileUploader: up.uploader,
        signal: controller.signal,
      }),
    ).rejects.toBeDefined();
    expect(up.uploads).toHaveLength(1);
    expect(fake.updateCalls).toHaveLength(0);
  });

  it('passes file bytes through size-only fallback without upload when data is absent', async () => {
    const fake = createFakeTarget();
    const up = createFakeUploader();
    const files: MarkdownExportFile[] = [
      { path: `Legacy ${PAGE_A}.md`, text: '![x](only-size.png)' },
      { path: 'only-size.png', size: 512 },
    ];
    const summary = await runNotionExportImport({
      workspaceId: 'ws-1',
      subject: 'alice',
      files,
      target: fake.target,
      fileUploader: up.uploader,
    });
    expect(up.uploads).toHaveLength(0);
    expect(summary.filesUploaded).toBe(0);
    expect(summary.filesSkipped).toBe(1);
  });
});
