// @vitest-environment jsdom
import { Node, getSchema } from '@tiptap/core';
import type { Editor, JSONContent } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Y from 'yjs';
import { ApiClientError } from '../../src/api.js';
import type { FileClient, StoredFile } from '../../src/file-client.js';
import { FileUploads } from '../../src/file-uploads.js';
import type { PlaceInClosedPage } from '../../src/file-uploads.js';
import { PageFileAccess } from '../../src/page-file-access.js';
import { createPageReader } from '../../src/editor/page-editor.js';
import { inspectDocument } from '../../src/editor/schema-guard.js';
import { documentExtensions } from '../../src/editor/schema.js';
import { doc, image, other, outline, p } from './documents.js';
import { closePages, connect, copyOf, openPage, pageOf, xmlOf } from './yjs-pages.js';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const pngFile = (name = 'cat.png') => new File([PNG], name, { type: 'text/plain' });
const textFile = (name = 'a.pdf') => new File(['%PDF'], name, { type: 'image/png' });

const urls = new Set<string>();
/** The types of all blobs that got an address. */
let shownTypes: string[] = [];
let accesses: PageFileAccess[] = [];
beforeEach(() => {
  let count = 0;
  shownTypes = [];
  Object.assign(URL, {
    createObjectURL: ({ type }: Blob) => {
      shownTypes.push(type);
      count += 1;
      urls.add(`blob:${count}`);
      return `blob:${count}`;
    },
    revokeObjectURL: (url: string) => void urls.delete(url),
  });
  // jsdom has no `arrayBuffer` on a part of a file.
  Blob.prototype.arrayBuffer ??= function arrayBuffer(this: Blob): Promise<ArrayBuffer> {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.addEventListener('load', () => resolve(reader.result as ArrayBuffer));
      reader.readAsArrayBuffer(this);
    });
  };
});
afterEach(() => {
  closePages();
  for (const access of accesses) access.close();
  accesses = [];
  expect([...urls], 'every object URL is released').toEqual([]);
  vi.restoreAllMocks();
});

const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

/** The API for one tab. Uploads end when the test says so. */
class FakeApi implements FileClient {
  readonly finish = new Map<string, (error?: unknown) => void>();
  readonly progress = new Map<string, (part: number) => void>();
  readonly downloads: string[] = [];
  readonly removed: string[] = [];
  readonly signals: AbortSignal[] = [];
  readonly uploads: FileUploads;
  /** The names that the server has, by file ID. */
  readonly names = new Map<string, string>();
  missing = new Set<string>();
  settingsOf = { uploads: true, maxBytes: 1_000 };

  constructor(placeInClosedPage: PlaceInClosedPage = async () => false) {
    this.uploads = new FileUploads({ guard: { setHeld: () => undefined }, placeInClosedPage });
  }

  settings = async () => this.settingsOf;
  details: FileClient['details'] = async (pageId, fileId) => {
    if (this.missing.has(fileId)) throw new ApiClientError('x', 404, 'file_not_found');
    const name = this.names.get(fileId) ?? 'unnamed';
    return { id: fileId, pageId, name, type: 'application/octet-stream', size: 2_048 };
  };
  upload: FileClient['upload'] = (pageId, file, name, { signal, onProgress }) =>
    new Promise((resolve, reject) => {
      const stored: StoredFile = {
        id: `id-${name}`,
        pageId,
        name,
        type: 'application/octet-stream',
        size: file.size,
      };
      this.signals.push(signal);
      signal.addEventListener('abort', () => reject(new Error('aborted')));
      this.progress.set(name, onProgress);
      this.finish.set(name, (error) => (error === undefined ? resolve(stored) : reject(error)));
    });
  download: FileClient['download'] = async (pageId, fileId) => {
    this.downloads.push(`${pageId}/${fileId}`);
    if (this.missing.has(fileId)) throw new ApiClientError('x', 404, 'file_not_found');
    return new Blob([PNG]);
  };
  remove: FileClient['remove'] = async (_pageId, fileId) => void this.removed.push(fileId);

  access(pageId = 'p', subject = 's'): PageFileAccess {
    const target = { workspaceId: 'w', pageId, subject };
    const access = new PageFileAccess({ target, client: this, uploads: this.uploads });
    accesses.push(access);
    return access;
  }

  async end(name: string, error?: unknown): Promise<void> {
    const finish = this.finish.get(name);
    if (finish === undefined) throw new Error(`No upload of ${name}`);
    finish(error);
    await settle();
  }
}

async function open(
  api: FakeApi,
  page: Y.Doc,
  { pageId = 'p', editable = true } = {},
): Promise<Editor> {
  const editor = openPage(page, editable, api.access(pageId));
  await settle();
  return editor;
}

function transfer(
  type: 'paste' | 'drop',
  files: readonly File[],
  data: Record<string, string> = {},
): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  const value = {
    files,
    types: [...Object.keys(data), ...(files.length > 0 ? ['Files'] : [])],
    items: [],
    getData: (key: string) => data[key] ?? '',
  };
  const key = type === 'paste' ? 'clipboardData' : 'dataTransfer';
  Object.defineProperty(event, key, { value });
  Object.assign(event, { clientX: 1, clientY: 1 });
  return event;
}

async function paste(editor: Editor, files: readonly File[], data = {}): Promise<Event> {
  const event = transfer('paste', files, data);
  editor.view.dom.dispatchEvent(event);
  await settle();
  return event;
}

const attrsOf = (editor: Editor, index = 0) => editor.state.doc.child(index).attrs;
const textIn = (editor: Editor): string => editor.view.dom.textContent ?? '';
const button = (editor: Editor, label: string): HTMLButtonElement | undefined =>
  [...editor.view.dom.querySelectorAll('button')].find(({ textContent }) => textContent === label);
const click = async (editor: Editor, label: string): Promise<void> => {
  const found = button(editor, label);
  if (found === undefined) throw new Error(`No button "${label}"`);
  found.click();
  await settle();
};
const stored = (type: 'image' | 'file', attrs: Record<string, unknown> = {}): JSONContent =>
  other(type, { name: 'x.png', fileId: 'f', pageId: 'p', ...attrs })();

describe('pasted files', () => {
  it('are images or files by their content, wait in the page and get their IDs at the end', async () => {
    const api = new FakeApi();
    const page = pageOf(doc(p()));
    const editor = await open(api, page);
    await paste(editor, [pngFile(), textFile()]);
    expect(outline(editor.state.doc)).toEqual(['image', 'file', 'paragraph']);
    expect(attrsOf(editor)).toMatchObject({ name: 'cat.png', fileId: null });
    expect(textIn(editor)).toContain('Uploading, 0%');
    api.progress.get('cat.png')?.(0.555);
    expect(textIn(editor)).toContain('Uploading, 55%');
    expect(editor.view.dom.querySelector('progress')?.value).toBe(0.555);

    // Text can be written meanwhile.
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, 'more');
    await api.end('cat.png');
    await api.end('a.pdf');
    const reference = { pageId: 'p', uploadId: null };
    expect(attrsOf(editor)).toMatchObject({ ...reference, fileId: 'id-cat.png', src: null });
    expect(attrsOf(editor, 1)).toMatchObject({ ...reference, fileId: 'id-a.pdf', size: 4 });
    expect(textIn(editor)).toContain('a.pdf4 bytesDownload');
    expect(editor.state.doc.child(2).textContent).toBe('more');
    // Nothing in the page is an address, and nothing is a secret.
    expect(xmlOf(page)).not.toMatch(/blob:|http|stub/);
  });

  it('go below a line with text', async () => {
    const editor = await open(new FakeApi(), pageOf(doc(p('ab'), p('c'))));
    editor.commands.setTextSelection(2);
    await paste(editor, [pngFile()]);
    expect(outline(editor.state.doc)).toEqual(['paragraph ab', 'image', 'paragraph c']);
  });

  it.each([
    ['text of a spreadsheet with its picture', { 'text/html': '<b>1</b>', 'text/plain': '1' }],
    ['what the editor copied', { 'text/html': '<p data-pm-slice="1 1 []">1</p>' }],
  ])('are not taken from %s', async (_name, data) => {
    const api = new FakeApi();
    const editor = await open(api, pageOf(doc(p())));
    await paste(editor, [pngFile()], data);
    expect(outline(editor.state.doc)).toEqual(['paragraph 1']);
    expect(api.finish.size).toBe(0);
  });

  it.each([
    ['an image of a web page', { 'text/html': '<img src="https://example.com/a.png">' }],
    ['a file of the Finder, which adds its name', { 'text/plain': 'cat.png' }],
  ])('are taken from %s', async (_name, data) => {
    const editor = await open(new FakeApi(), pageOf(doc(p())));
    await paste(editor, [pngFile()], data);
    expect(attrsOf(editor)).toMatchObject({ name: 'cat.png', src: null });
  });

  it('are refused with a reason when they are too large or cannot be stored', async () => {
    const api = new FakeApi();
    const access = api.access();
    const editor = openPage(pageOf(doc(p())), true, access);
    await settle();
    const large = new File([new Uint8Array(1_001)], 'large.zip');
    await paste(editor, [large, textFile()]);
    expect(outline(editor.state.doc)).toEqual(['file', 'paragraph']);
    expect(access.getNotice()).toBe(
      'Not uploaded, because a file can have at most 1000 bytes: “large.zip”',
    );
    const other = new FakeApi();
    other.settingsOf = { uploads: false, maxBytes: 0 };
    const closed = other.access();
    const second = openPage(pageOf(doc(p())), true, closed);
    await settle();
    await paste(second, [textFile()]);
    expect(outline(second.state.doc)).toEqual(['paragraph']);
    expect(closed.getNotice()).toContain('cannot store files');
  });

  it('do nothing in a page that is read-only', async () => {
    const api = new FakeApi();
    const editor = await open(api, pageOf(doc(p('a'))), { editable: false });
    await paste(editor, [pngFile()]);
    expect(outline(editor.state.doc)).toEqual(['paragraph a']);
  });
});

describe('dropped files', () => {
  it('go where they were dropped, also when the page changes meanwhile', async () => {
    const api = new FakeApi();
    const editor = await open(api, pageOf(doc(p('ab'), p('cd'))));
    vi.spyOn(editor.view, 'posAtCoords').mockReturnValue({ pos: 7, inside: -1 });
    const event = transfer('drop', [textFile()]);
    editor.view.dom.dispatchEvent(event);
    editor.commands.insertContentAt(0, p('new'));
    await settle();
    expect(event.defaultPrevented).toBe(true);
    expect(outline(editor.state.doc)).toEqual([
      'paragraph new',
      'paragraph ab',
      'paragraph cd',
      'file',
      'paragraph',
    ]);
  });

  it('never make the browser leave the page', async () => {
    await open(new FakeApi(), pageOf(doc(p('a'))), { editable: false });
    for (const [files, isPrevented] of [
      [[textFile()], true],
      [[], false],
    ] as const) {
      const event = transfer('drop', files);
      document.body.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(isPrevented);
    }
  });
});

describe('an upload', () => {
  it('that fails can be repeated, and only its own block changes', async () => {
    const api = new FakeApi();
    const editor = await open(api, pageOf(doc(p())));
    await paste(editor, [textFile()]);
    await api.end('a.pdf', new ApiClientError('x', 503, 'storage_unavailable'));
    expect(textIn(editor)).toContain('Not uploaded. The file storage did not work.');
    await click(editor, 'Try again');
    expect(textIn(editor)).toContain('Uploading');
    await api.end('a.pdf');
    expect(attrsOf(editor)).toMatchObject({ fileId: 'id-a.pdf' });
  });

  it('that cannot succeed can only be removed', async () => {
    const api = new FakeApi();
    const editor = await open(api, pageOf(doc(p('a'))));
    await paste(editor, [textFile()]);
    await api.end('a.pdf', new ApiClientError('x', 413, 'file_too_large'));
    expect(button(editor, 'Try again')).toBeUndefined();
    await click(editor, 'Remove');
    // The empty line at the end came with the block, as with every other one.
    expect(outline(editor.state.doc)).toEqual(['paragraph a', 'paragraph']);
  });

  it('is cancelled together with its block', async () => {
    const api = new FakeApi();
    const editor = await open(api, pageOf(doc(p('a'))));
    await paste(editor, [pngFile()]);
    await click(editor, 'Cancel');
    expect(api.signals[0]?.aborted).toBe(true);
    expect(outline(editor.state.doc)).toEqual(['paragraph a', 'paragraph']);
    editor.commands.undo();
    expect(outline(editor.state.doc)).toEqual(['paragraph a']);
  });

  it('is one step of undo, and redo brings the finished block back', async () => {
    const api = new FakeApi();
    const editor = await open(api, pageOf(doc(p('a'))));
    await paste(editor, [textFile()]);
    await api.end('a.pdf');
    editor.commands.undo();
    expect(outline(editor.state.doc)).toEqual(['paragraph a']);
    editor.commands.redo();
    expect(attrsOf(editor, 1)).toMatchObject({ fileId: 'id-a.pdf', uploadId: null, size: 4 });
    expect(textIn(editor)).toContain('Download');
  });

  it('that ends while its block is undone finds it after redo', async () => {
    const api = new FakeApi();
    const editor = await open(api, pageOf(doc(p('a'))));
    await paste(editor, [textFile()]);
    editor.commands.undo();
    await api.end('a.pdf');
    expect(outline(editor.state.doc)).toEqual(['paragraph a']);
    editor.commands.redo();
    await settle();
    expect(attrsOf(editor, 1)).toMatchObject({ fileId: 'id-a.pdf', uploadId: null });
    expect(api.removed).toEqual([]);
  });

  it('finds a block that another tab brings back after this one has left the page', async () => {
    const [mine, theirs] = [new FakeApi(), new FakeApi()];
    const a = pageOf(doc(p('a')));
    const b = copyOf(a);
    connect(a, b);
    const first = await open(mine, a);
    const second = await open(theirs, b);
    await paste(first, [textFile()]);
    second.commands.deleteRange({ from: 3, to: 4 });
    await mine.end('a.pdf');
    expect(outline(first.state.doc)).not.toContain('file');
    first.destroy();
    second.commands.undo();
    expect(attrsOf(second, 1)).toMatchObject({ fileId: null });
    expect(mine.removed).toEqual([]);

    await open(mine, a);
    await settle();
    expect(attrsOf(second, 1)).toMatchObject({ fileId: 'id-a.pdf', uploadId: null });
  });

  it('is hidden from the next user of the tab', () => {
    const api = new FakeApi();
    const source = { kind: 'file', file: new Blob([PNG]), preview: null } as const;
    const id = api.access('p', 'alice').upload('cat.png', source);
    expect(api.access('p', 'alice').uploadOf(id)?.name).toBe('cat.png');
    expect(api.access('elsewhere', 'alice').sourceOf(id)).toBe(source);
    const next = api.access('p', 'bob');
    expect([next.uploadOf(id), next.sourceOf(id)]).toEqual([undefined, undefined]);
  });

  it('is a placeholder for another person, who can also replace or remove it', async () => {
    const [mine, theirs] = [new FakeApi(), new FakeApi()];
    const a = pageOf(doc(p()));
    const b = copyOf(a);
    connect(a, b);
    const first = await open(mine, a);
    const second = await open(theirs, b);
    await paste(first, [textFile()]);
    expect(textIn(second)).toContain('a.pdfNot uploaded yet.');
    expect(button(second, 'Choose file')).toBeDefined();
    expect(button(second, 'Cancel')).toBeUndefined();
    second.setEditable(false);
    await mine.end('a.pdf');
    expect(textIn(second)).toContain('a.pdf4 bytesDownload');
    expect(button(second, 'Download')?.disabled).toBe(false);
    expect(xmlOf(a)).toBe(xmlOf(b));
  });
});

describe('an uploaded image', () => {
  it('is loaded with the client and released with its block', async () => {
    const api = new FakeApi();
    const editor = await open(api, pageOf(doc(stored('image', { alt: 'A cat' }), p('a'))));
    const img = editor.view.dom.querySelector('img');
    expect(img?.getAttribute('src')).toMatch(/^blob:/);
    expect(img?.alt).toBe('A cat');
    expect(editor.view.dom.querySelector('figcaption')).toBeNull();
    expect(api.downloads).toEqual(['p/f']);
    expect(editor.getHTML()).not.toContain('blob:');
    editor.commands.deleteRange({ from: 0, to: 1 });
    expect(urls.size).toBe(0);
  });

  it('is loaded once for two blocks', async () => {
    const api = new FakeApi();
    const editor = await open(api, pageOf(doc(stored('image'), stored('image'), p('a'))));
    expect(api.downloads).toHaveLength(1);
    editor.commands.deleteRange({ from: 0, to: 1 });
    expect(urls.size).toBe(1);
    editor.destroy();
    expect(urls.size).toBe(0);
  });

  it('that cannot be read says so, and shows nothing', async () => {
    const api = new FakeApi();
    api.missing.add('f');
    const editor = await open(api, pageOf(doc(stored('image'), p('a'))));
    expect(textIn(editor)).toContain('Image not available. The file does not exist');
    expect(editor.view.dom.querySelector('img')?.hidden).toBe(true);
  });

  it('is also shown in a page that a newer version wrote', async () => {
    const api = new FakeApi();
    const page = pageOf(doc(stored('image'), other('kanban')()));
    const element = document.createElement('div');
    const reader = createPageReader(element, page.getXmlFragment('content'), api.access());
    await settle();
    expect(element.querySelector('img')?.getAttribute('src')).toMatch(/^blob:/);
    reader.destroy();
  });

  it('keeps an image with an address as it was', async () => {
    const api = new FakeApi();
    const page = pageOf(doc(image('https://example.com/a.png', 'x'), p('a')));
    const editor = await open(api, page);
    const src = editor.view.dom.querySelector('img')?.getAttribute('src');
    expect([src, api.downloads]).toEqual(['https://example.com/a.png', []]);
    expect(xmlOf(page)).toContain('<image alt="x" src="https://example.com/a.png"></image>');
  });
});

describe('a block that is copied into another page', () => {
  const htmlOf = (editor: Editor): string => {
    const { doc: content } = editor.state;
    return editor.view.serializeForClipboard(content.slice(0, content.content.size)).dom.innerHTML;
  };

  it('gets a file of its own when this tab has copied it', async () => {
    const api = new FakeApi();
    const source = await open(api, pageOf(doc(stored('file', { fileId: 'copied' }), p('a'))));
    const html = htmlOf(source);
    const target = await open(api, pageOf(doc(p())), { pageId: 'q' });
    target.view.pasteHTML(html);
    await settle();
    expect(api.downloads).toEqual(['p/copied']);
    expect(attrsOf(target)).toMatchObject({ fileId: 'copied', pageId: 'p' });
    await api.end('x.png');
    expect(attrsOf(target)).toMatchObject({ fileId: 'id-x.png', pageId: 'q', uploadId: null });
    expect(attrsOf(source)).toMatchObject({ fileId: 'copied', pageId: 'p' });
  });

  it('stays closed when the user may not read the original', async () => {
    const api = new FakeApi();
    api.missing.add('secret');
    const source = await open(api, pageOf(doc(stored('file', { fileId: 'secret' }), p('a'))));
    const target = await open(api, pageOf(doc(p())), { pageId: 'q' });
    target.view.pasteHTML(htmlOf(source));
    await settle();
    expect(textIn(target)).toContain('Not uploaded. The file does not exist, or you do not have');
    expect(api.finish.size).toBe(0);
  });

  it('is not copied without a question when it comes from anywhere else', async () => {
    const api = new FakeApi();
    const editor = await open(api, pageOf(doc(p())), { pageId: 'q' });
    editor.view.pasteHTML(
      '<div data-type="file" data-file-id="named" data-page-id="p" data-name="plan.pdf"></div>',
    );
    await settle();
    expect(api.downloads).toEqual([]);
    expect(textIn(editor)).toContain('This file belongs to another page');
    await click(editor, 'Copy to this page');
    expect(api.downloads).toEqual([]);
    await click(editor, 'Copy');
    expect(api.downloads).toEqual(['p/named']);
    await api.end('unnamed');
    expect(attrsOf(editor)).toMatchObject({ fileId: 'id-unnamed', pageId: 'q' });
    editor.commands.undo();
    expect(textIn(editor)).not.toContain('unnamed');
  });

  const foreignBlock = (attrs: Record<string, unknown> = {}): JSONContent =>
    stored('file', { name: 'logo.png', fileId: 'secret', pageId: 'private', ...attrs });

  it('is copied only after a question with the name that the server has', async () => {
    const api = new FakeApi();
    api.names.set('secret', 'salaries.xlsx');
    const editor = await open(api, pageOf(doc(foreignBlock(), p('a'))));
    await click(editor, 'Copy to this page');
    expect(textIn(editor)).toContain('salaries.xlsx');
    expect(textIn(editor)).toContain('(2 KB)');
    expect(textIn(editor)).toContain('everybody who can read this page can open the copy');
    expect(textIn(editor)).not.toContain('logo.png');
    await click(editor, 'Cancel');
    expect([api.downloads, textIn(editor).includes('logo.png')]).toEqual([[], true]);
    await click(editor, 'Copy to this page');
    await click(editor, 'Copy');
    // The copy keeps the real name too.
    expect([...api.finish.keys()]).toEqual(['salaries.xlsx']);
    await api.end('salaries.xlsx');
    expect(attrsOf(editor)).toMatchObject({ name: 'salaries.xlsx', pageId: 'p' });
  });

  it('asks again when the block is about another file by then', async () => {
    const api = new FakeApi();
    api.names.set('harmless', 'logo.png').set('secret', 'logo.png');
    const editor = await open(api, pageOf(doc(foreignBlock({ fileId: 'harmless' }), p('a'))));
    await click(editor, 'Copy to this page');
    expect(button(editor, 'Copy')).toBeDefined();
    editor.view.dispatch(editor.state.tr.setNodeAttribute(0, 'fileId', 'secret'));
    expect(button(editor, 'Copy')).toBeUndefined();
    await click(editor, 'Copy to this page');
    await click(editor, 'Copy');
    expect(api.downloads).toEqual(['private/secret']);
  });

  it('does not ask about a file when the block is about another one by the answer', async () => {
    const api = new FakeApi();
    let answer: (file: StoredFile) => void = () => undefined;
    api.details = () => new Promise((resolve) => (answer = resolve));
    const editor = await open(api, pageOf(doc(foreignBlock({ fileId: 'harmless' }), p('a'))));
    await click(editor, 'Copy to this page');
    editor.view.dispatch(editor.state.tr.setNodeAttribute(0, 'fileId', 'secret'));
    answer({ id: 'harmless', pageId: 'private', name: 'harmless.png', type: 'image/png', size: 1 });
    await settle();
    expect(textIn(editor)).not.toContain('harmless.png');
    expect(button(editor, 'Copy')).toBeUndefined();
    expect(button(editor, 'Copy to this page')).toBeDefined();
  });

  describe('in the question', () => {
    let now = 0;
    beforeEach(() => {
      now = 1_000;
      vi.spyOn(performance, 'now').mockImplementation(() => now);
    });
    /** Opens the question, and returns how to press its button that copies. */
    async function ask(api: FakeApi): Promise<(event: Event) => boolean> {
      const editor = await open(api, pageOf(doc(foreignBlock(), p('a'))));
      await click(editor, 'Copy to this page');
      const copy = button(editor, 'Copy');
      if (copy === undefined) throw new Error('No question');
      return (event) => copy.dispatchEvent(event);
    }
    const pointer = (detail: number) => new MouseEvent('click', { detail, bubbles: true });

    it('takes no second click of a double click', async () => {
      const api = new FakeApi();
      const press = await ask(api);
      now += 10_000;
      press(pointer(2));
      expect(api.downloads).toEqual([]);
      press(pointer(1));
      expect(api.downloads).toEqual(['private/secret']);
    });

    it('takes no click before anybody can have read it', async () => {
      const api = new FakeApi();
      const press = await ask(api);
      now += 499;
      press(pointer(1));
      expect(api.downloads).toEqual([]);
      now += 1;
      press(pointer(1));
      expect(api.downloads).toEqual(['private/secret']);
    });

    it('takes the keyboard at once, but not a key that is held', async () => {
      const api = new FakeApi();
      const press = await ask(api);
      const keydown = (key: string, repeat: boolean) =>
        new KeyboardEvent('keydown', { key, repeat, bubbles: true, cancelable: true });
      // A browser makes a click of the key only if nobody has prevented it.
      expect([press(keydown('Enter', true)), press(keydown('Enter', false))]).toEqual([
        false,
        true,
      ]);
      // A held Tab goes on to the next button.
      expect(press(keydown('Tab', true))).toBe(true);
      press(pointer(0));
      expect(api.downloads).toEqual(['private/secret']);
    });
  });

  it('says when the user may not read the original, and copies nothing', async () => {
    const api = new FakeApi();
    api.missing.add('secret');
    const editor = await open(api, pageOf(doc(foreignBlock(), p('a'))));
    await click(editor, 'Copy to this page');
    expect(textIn(editor)).toContain('The file cannot be copied. The file does not exist, or you');
    expect(button(editor, 'Copy to this page')).toBeUndefined();
    expect(api.downloads).toEqual([]);
  });

  it('shows a reader neither the file nor a button', async () => {
    const api = new FakeApi();
    const page = pageOf(doc(stored('image', { pageId: 'elsewhere' }), p('a')));
    const editor = await open(api, page, { editable: false });
    expect(textIn(editor)).toContain('This file belongs to another page, so it is not shown here.');
    expect(textIn(editor)).not.toContain('If you copy it');
    expect(editor.view.dom.querySelectorAll('button')).toHaveLength(0);
    expect(api.downloads).toEqual([]);
  });

  it('keeps its file within the same page', async () => {
    const api = new FakeApi();
    const editor = await open(api, pageOf(doc(stored('file'), p())));
    const html = htmlOf(editor);
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    editor.view.pasteHTML(html);
    await settle();
    expect(attrsOf(editor, 1)).toMatchObject({ fileId: 'f', pageId: 'p' });
    expect(api.downloads).toEqual([]);
  });
});

describe('text around a file of another page', () => {
  /** What a planted block looks like: its file belongs to a page that only the victim can read. */
  const planted = stored('file', { name: 'logo.png', fileId: 'secret', pageId: 'private' });
  const shared = () => pageOf(doc(p('before'), planted, p('after')));

  /** Sends a real event of the browser through the editor, and returns the HTML in the clipboard. */
  function send(
    editor: Editor,
    type: 'copy' | 'cut' | 'dragstart' | 'drop',
    data = new Map<string, string>(),
  ): Map<string, string> {
    const transferred = {
      files: [],
      items: [],
      types: [...data.keys()],
      getData: (key: string) => data.get(key) ?? '',
      setData: (key: string, value: string) => void data.set(key, value),
      clearData: () => data.clear(),
    };
    const event = new Event(type, { bubbles: true, cancelable: true });
    const key = type === 'copy' || type === 'cut' ? 'clipboardData' : 'dataTransfer';
    Object.defineProperty(event, key, { value: transferred });
    Object.assign(event, { clientX: 1, clientY: 1 });
    editor.view.dom.dispatchEvent(event);
    return data;
  }
  const htmlOf = (data: Map<string, string>): string => data.get('text/html') ?? '';

  it.each(['copy', 'cut'] as const)('is moved by %s and paste without the file', async (type) => {
    const api = new FakeApi();
    const editor = await open(api, shared());
    editor.commands.selectAll();
    const html = htmlOf(send(editor, type));
    expect(html).toContain('secret');
    const target = await open(api, pageOf(doc(p())), { pageId: 'q' });
    for (const each of [editor, target]) {
      each.view.pasteHTML(html);
      await settle();
      expect(textIn(each)).toContain('This file belongs to another page');
    }
    expect([api.downloads, api.finish.size]).toEqual([[], 0]);
  });

  it('is dragged within its page without the file', async () => {
    const api = new FakeApi();
    const editor = await open(api, shared());
    // The text before the block, the block, and a part of the text after it.
    editor.commands.setTextSelection({ from: 1, to: 11 });
    const data = send(editor, 'dragstart');
    expect(htmlOf(data)).toContain('secret');
    vi.spyOn(editor.view, 'posAtCoords').mockReturnValue({ pos: 14, inside: -1 });
    send(editor, 'drop', data);
    await settle();
    expect(outline(editor.state.doc).filter((line) => line === 'file')).toHaveLength(1);
    expect(editor.state.doc.textContent).not.toBe('beforeafter');
    expect([api.downloads, api.finish.size]).toEqual([[], 0]);
  });

  it('forgets the files of an earlier copy', async () => {
    const api = new FakeApi();
    const own = await open(api, pageOf(doc(stored('file', { fileId: 'mine' }), p('text'))));
    own.commands.selectAll();
    const html = htmlOf(send(own, 'copy'));
    own.commands.setTextSelection({ from: 2, to: 6 });
    send(own, 'copy');
    const target = await open(api, pageOf(doc(p())), { pageId: 'q' });
    target.view.pasteHTML(html);
    await settle();
    expect(textIn(target)).toContain('This file belongs to another page');
    expect(api.downloads).toEqual([]);
  });

  it('does not take over an upload that belongs to another page', async () => {
    const api = new FakeApi();
    const source = await open(api, pageOf(doc(p())), { pageId: 'private' });
    await paste(source, [textFile()]);
    const uploadId = String(attrsOf(source)['uploadId']);
    const waiting = other('file', { name: 'logo.png', uploadId })();
    const editor = await open(api, pageOf(doc(p('before'), waiting, p('after'))));
    editor.commands.selectAll();
    const html = htmlOf(send(editor, 'copy'));
    const target = await open(api, pageOf(doc(p())), { pageId: 'q' });
    target.view.pasteHTML(html);
    await settle();
    expect([...api.finish.keys()]).toEqual(['a.pdf']);
    // Copied from its own page, the same block starts an upload to the other page.
    source.commands.selectAll();
    target.view.pasteHTML(htmlOf(send(source, 'copy')));
    await settle();
    expect(api.signals).toHaveLength(2);
  });
});

describe('an upload that ends while its page is read-only', () => {
  const placeInClosedPage = (places: string[]): PlaceInClosedPage => {
    return async ({ id }, _file, claim) => {
      places.push(id);
      return claim();
    };
  };

  it.each(['opened that way', 'that became so'])(
    'goes on as for a closed page: %s',
    async (how) => {
      const places: string[] = [];
      const api = new FakeApi(placeInClosedPage(places));
      const editor = await open(api, pageOf(doc(p())));
      await paste(editor, [textFile()]);
      const { uploadId } = attrsOf(editor);
      if (how === 'that became so') editor.setEditable(false);
      else {
        editor.destroy();
        const element = document.createElement('div');
        const newer = pageOf(doc(other('kanban')()));
        createPageReader(element, newer.getXmlFragment('content'), api.access());
        await settle();
      }
      await api.end('a.pdf');
      expect(places).toEqual([uploadId]);
      expect(api.removed).toEqual([]);
    },
  );
});

it('an upload is done when its page is opened and a block has the file already', async () => {
  const api = new FakeApi(async (_upload, _file, claim) => {
    claim();
    throw new ApiClientError('x', 0, 'network_error');
  });
  const first = await open(api, pageOf(doc(p())));
  await paste(first, [textFile()]);
  first.destroy();
  await api.end('a.pdf');
  expect(api.uploads.getFailed()).toHaveLength(1);
  // The change had arrived, only its answer was lost.
  const placed = stored('file', { name: 'a.pdf', fileId: 'id-a.pdf' });
  const again = await open(api, pageOf(doc(placed, p('a'))));
  again.destroy();
  expect([api.uploads.getFailed(), api.removed]).toEqual([[], []]);
});

describe('the preview of an upload', () => {
  /** Answers the next file dialog. */
  const chooseNext = (chosen: File): void => {
    vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementationOnce(function click(
      this: HTMLInputElement,
    ) {
      Object.defineProperty(this, 'files', { value: [chosen] });
      this.dispatchEvent(new Event('change'));
    });
  };
  const waitingImage = () => pageOf(doc(other('image', { name: 'x', uploadId: 'gone' })(), p('a')));

  it('is never made of an SVG, also not in an image block', async () => {
    const api = new FakeApi();
    const editor = await open(api, waitingImage());
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
    chooseNext(new File([svg], 'x.svg', { type: 'image/svg+xml' }));
    await click(editor, 'Choose file');
    expect(textIn(editor)).toContain('Uploading');
    expect(editor.view.dom.querySelector('img')?.hidden).toBe(true);
    expect(shownTypes).toEqual([]);
  });

  it('has the type that was found, not the one of the file', async () => {
    const api = new FakeApi();
    const editor = await open(api, waitingImage());
    chooseNext(new File([PNG, '<script>alert(1)</script>'], 'x.html', { type: 'text/html' }));
    await click(editor, 'Choose file');
    expect(editor.view.dom.querySelector('img')?.hidden).toBe(false);
    expect(shownTypes).toEqual(['image/png']);
  });
});

describe('a file', () => {
  it('is downloaded with its name', async () => {
    const api = new FakeApi();
    const names: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click(
      this: HTMLAnchorElement,
    ) {
      names.push(this.download);
    });
    const editor = await open(api, pageOf(doc(stored('file', { name: 'a b.pdf' }), p('a'))), {
      editable: false,
    });
    await click(editor, 'Download');
    expect([names, api.downloads]).toEqual([['a b.pdf'], ['p/f']]);
    await settle(1_100);
    api.missing.add('f');
    await click(editor, 'Download');
    expect(textIn(editor)).toContain('The file does not exist, or you do not have access to it.');
  });

  it('with an address of an import can be opened, but only on the web', async () => {
    const openWindow = vi.spyOn(window, 'open').mockReturnValue(null);
    const content = doc(
      other('file', { url: 'https://example.com/a.pdf', name: 'a.pdf' })(),
      other('file', { url: 'javascript:alert(1)', name: 'b.pdf' })(),
    );
    const editor = await open(new FakeApi(), pageOf(content), { editable: false });
    expect(editor.view.dom.querySelectorAll('button')).toHaveLength(1);
    await click(editor, 'Open');
    expect(openWindow.mock.calls).toEqual([
      ['https://example.com/a.pdf', '_blank', 'noopener,noreferrer'],
    ]);
  });
});

it('a tab with the schema before this one sees that it must not edit the page', () => {
  const isFileNode = ({ name }: { name: string }) => name === 'image' || name === 'file';
  const oldNode = (name: string, attributes: readonly string[]) =>
    Node.create({
      name,
      group: 'block',
      atom: true,
      addAttributes: () =>
        Object.fromEntries(attributes.map((attribute) => [attribute, { default: null }])),
    });
  const before = getSchema([
    ...documentExtensions.filter((extension) => !isFileNode(extension)),
    oldNode('image', ['src', 'alt']),
    oldNode('file', ['url', 'name']),
  ]);
  const known = doc(image('https://example.com/a.png'), other('file', { url: 'x', name: 'y' })());
  expect(inspectDocument(pageOf(known), before)).toBeNull();
  for (const type of ['image', 'file'] as const) {
    const found = inspectDocument(pageOf(doc(stored(type))), before);
    expect(found?.kind).toBe('content');
  }
});
