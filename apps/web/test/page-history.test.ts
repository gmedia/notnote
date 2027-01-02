// @vitest-environment jsdom
import type { JSONContent } from '@tiptap/core';
import type { EditorDocument } from '@notnote/editor';
import * as Y from 'yjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REMOTE_ORIGIN } from '../src/collab-client.js';
import { SCHEMA_FIELD } from '../src/editor/schema-guard.js';
import { SCHEMA_VERSION } from '../src/editor/schema.js';
import { CONTENT_LOAD_ORIGIN, encodeBase64, isLocalEditOrigin } from '../src/page-content-sync.js';
import {
  RESTORE_ORIGIN,
  VersionSnapshotScheduler,
  blockName,
  changedBlocks,
  countBlocks,
  diffDocuments,
  documentFromSnapshot,
  editorDocOf,
  nodeText,
  rememberEditorDoc,
  restoreVersion,
  snapshotOfDoc,
} from '../src/page-history.js';
import type { PageVersionsClient } from '../src/page-versions-client.js';
import { createDoc } from '../src/safe-update.js';
import {
  FULL_DOCUMENT,
  br,
  doc,
  h,
  hr,
  image,
  li,
  other,
  p,
  text,
  ul,
} from './editor/documents.js';
import {
  bytesOf,
  closePages,
  connect,
  copyOf,
  openPage,
  pageOf,
  xmlOf,
} from './editor/yjs-pages.js';

afterEach(closePages);

const snapshotOf = (json: JSONContent): string => snapshotOfDoc(pageOf(json));

describe('documentFromSnapshot', () => {
  it.each([
    ['every node and mark', FULL_DOCUMENT],
    ['an empty paragraph', doc(p())],
  ])('reads back %s as the editor shows it', (_name, json) => {
    const page = pageOf(json);
    const before = bytesOf(page);
    const shown = openPage(copyOf(page), false).getJSON();
    expect(documentFromSnapshot(snapshotOfDoc(page))).toEqual(shown);
    expect(bytesOf(page)).toBe(before);
  });

  it('reads what was typed in an editor', () => {
    const page = createDoc();
    const editor = openPage(page);
    editor.commands.insertContent([h(2, 'Plan'), p('with ', text('bold', 'bold'))]);
    expect(documentFromSnapshot(snapshotOfDoc(page))).toEqual(editor.getJSON());
  });

  it('shows a page without any content as an empty one', () => {
    expect(nodeText(documentFromSnapshot(snapshotOfDoc(createDoc())))).toBe('');
  });

  it.each(['%%%', encodeBase64(new Uint8Array([9, 9, 9, 9]))])('refuses the snapshot %j', (bad) => {
    expect(() => documentFromSnapshot(bad)).toThrow('This version cannot be read');
  });

  it('refuses content that it would lose', () => {
    const newer = snapshotOf(doc(p('a'), other('kanban')(p('card'))));
    expect(() => documentFromSnapshot(newer)).toThrow('written by a newer NotNote');
  });
});

describe('diffDocuments', () => {
  const current = doc(h(1, 'Plan'), p('one two three'), p('only now'), p('stays'));
  const version = doc(h(1, 'Plan'), p('one two four'), p('stays'), ul(li(p('a')), li(p('b'))));

  it('counts what the version brings back and what it takes away', () => {
    const comparison = diffDocuments(current, version);
    expect(comparison.isSame).toBe(false);
    const blocks = changedBlocks(comparison);
    expect(countBlocks(blocks)).toEqual({ changed: 1, added: 1, removed: 1, moved: 0 });
    const textOf = (state: string) =>
      blocks
        .filter((block) => block.state === state)
        .map((block) => nodeText((block.after ?? block.before)?.node));
    expect(textOf('changed')).toEqual(['one two four']);
    expect(textOf('removed')).toEqual(['only now']);
    // The comparison has five blocks for the list, which is one thing to a reader.
    expect(comparison.counts.added).toBe(5);
    expect(textOf('added')).toEqual(['a\nb']);
  });

  it('keeps two lists that are next to each other apart', () => {
    const lists = doc(p('x'), ul(li(p('first'))), p('y'), ul(li(p('second'))));
    const blocks = changedBlocks(diffDocuments(doc(p('x'), p('y')), lists));
    expect(blocks.map((block) => nodeText(block.after?.node))).toEqual(['first', 'second']);
  });

  it('finds nothing in two equal documents', () => {
    const comparison = diffDocuments(FULL_DOCUMENT, FULL_DOCUMENT);
    expect(comparison.isSame).toBe(true);
    expect(changedBlocks(comparison)).toEqual([]);
  });
});

describe('nodeText', () => {
  it('reads the text of a node and everything in it', () => {
    expect(nodeText(p('a ', text('b', 'bold'), br, 'c'))).toBe('a b\nc');
    expect(nodeText(doc(h(1, 'T'), p(), ul(li(p('x')), li(p('y')))))).toBe('T\nx\ny');
    expect(nodeText(p('to ', other('mention', { label: '@Ann' })()))).toBe('to @Ann');
    expect(nodeText(image('https://example.com/a.png', 'A cat'))).toBe('A cat');
    expect(nodeText(image('https://example.com/a.png'))).toBe('https://example.com/a.png');
  });

  it('is empty for everything without a text', () => {
    for (const node of [null, undefined, 'x', 3, [], {}, hr, p()]) expect(nodeText(node)).toBe('');
  });

  it('names a block that has no text', () => {
    expect(blockName({ type: 'horizontalRule' })).toBe('divider');
    expect(blockName({ type: 'tableOfContents' })).toBe('table of contents');
  });
});

describe('restoreVersion', () => {
  const openLive = (json: JSONContent, editable = true) => {
    const page = pageOf(json);
    const editor = openPage(page, editable);
    rememberEditorDoc(editor, page);
    const origins: unknown[] = [];
    page.on('update', (_update: Uint8Array, origin: unknown) => origins.push(origin));
    return { page, editor, origins };
  };

  it.each([
    ['other text', doc(p('now'), p('more')), doc(h(1, 'Then'), p('old'))],
    ['every block', doc(p('now')), FULL_DOCUMENT],
    ['from every block', FULL_DOCUMENT, doc(p('old'))],
    ['an empty page', doc(p('now'), ul(li(p('x')))), doc(p())],
  ])('brings back %s as one local edit', (_name, now, then) => {
    const { page, editor, origins } = openLive(now);
    const target = documentFromSnapshot(snapshotOf(then));
    restoreVersion(editor, page, target);
    expect(editor.getJSON()).toEqual(target);
    expect(documentFromSnapshot(snapshotOfDoc(page))).toEqual(target);
    expect(origins).toEqual([RESTORE_ORIGIN]);
    expect([REMOTE_ORIGIN, CONTENT_LOAD_ORIGIN]).not.toContain(RESTORE_ORIGIN);
    expect(isLocalEditOrigin(RESTORE_ORIGIN)).toBe(true);
    expect(page.getMap(SCHEMA_FIELD).has(String(SCHEMA_VERSION))).toBe(true);
  });

  it('reaches another open tab, and both can go on', () => {
    const { page, editor } = openLive(doc(p('now')));
    const otherPage = copyOf(page);
    const disconnect = connect(page, otherPage);
    const otherEditor = openPage(otherPage);
    restoreVersion(editor, page, documentFromSnapshot(snapshotOf(doc(p('then')))));
    expect(otherEditor.getText()).toBe('then');
    otherEditor.commands.insertContentAt(5, ' typed');
    editor.commands.insertContentAt(1, 'just ');
    expect(editor.getText()).toBe('just then typed');
    expect(xmlOf(page)).toBe(xmlOf(otherPage));
    disconnect();
  });

  it('can restore one version after the other', () => {
    const { page, editor } = openLive(doc(p('one')));
    const first = snapshotOfDoc(page);
    editor.commands.setContent(doc(p('two')));
    const second = snapshotOfDoc(page);
    for (const [snapshot, shown] of [
      [first, 'one'],
      [second, 'two'],
      [first, 'one'],
    ] as const) {
      restoreVersion(editor, page, documentFromSnapshot(snapshot));
      expect(editor.getText().trim()).toBe(shown);
    }
  });

  it('changes nothing for a read-only or closed editor, or an invalid document', () => {
    const readOnly = openLive(doc(p('now')), false);
    const target: EditorDocument = { type: 'doc', content: [{ type: 'paragraph' }] };
    expect(() => restoreVersion(readOnly.editor, readOnly.page, target)).toThrow(
      'cannot be edited',
    );

    const open = openLive(doc(p('now')));
    const invalid: EditorDocument = { type: 'doc', content: [{ type: 'kanban' }] };
    expect(() => restoreVersion(open.editor, open.page, invalid)).toThrow();
    expect(open.editor.getText()).toBe('now');
    open.editor.destroy();
    expect(() => restoreVersion(open.editor, open.page, target)).toThrow('cannot be edited');
    expect([...readOnly.origins, ...open.origins]).toEqual([]);
  });

  it('knows the document only of an editor that was remembered', () => {
    const { page, editor } = openLive(doc(p('a')));
    expect(editorDocOf(editor)).toBe(page);
    expect(editorDocOf(openPage(pageOf(doc(p('b')))))).toBeNull();
  });
});

describe('VersionSnapshotScheduler', () => {
  const MINUTE = 60_000;
  const create = vi.fn<PageVersionsClient['create']>();
  const unused = () => Promise.reject(new Error('Not used'));
  const client: PageVersionsClient = { list: unused, get: unused, create };
  const answer = (created: boolean) => ({
    created,
    version: { id: 'v', version: '1', createdAt: '2026-01-01', createdBy: null, byteSize: 2 },
  });
  let page: Y.Doc;
  let isEditable: boolean;
  let scheduler: VersionSnapshotScheduler;
  const edit = () => page.getMap('test').set('key', Math.random());

  beforeEach(() => {
    vi.useFakeTimers();
    create.mockReset().mockResolvedValue(answer(true));
    page = createDoc();
    isEditable = true;
    scheduler = new VersionSnapshotScheduler({ client, doc: page, isEditable: () => isEditable });
    scheduler.start();
  });
  afterEach(() => {
    scheduler.stop();
    vi.useRealTimers();
  });
  const wait = (minutes: number) => vi.advanceTimersByTimeAsync(minutes * MINUTE);

  it('stores nothing without a change', async () => {
    await wait(60);
    expect(create).not.toHaveBeenCalled();
  });

  it('stores a changed page once per interval', async () => {
    edit();
    await wait(4.9);
    edit();
    expect(create).not.toHaveBeenCalled();
    await wait(0.1);
    expect(create.mock.calls).toEqual([[snapshotOfDoc(page)]]);
    await wait(30);
    expect(create).toHaveBeenCalledTimes(1);
    edit();
    await wait(5);
    expect(create).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenLastCalledWith(snapshotOfDoc(page));
  });

  it('waits until the page can be edited', async () => {
    isEditable = false;
    edit();
    await wait(5);
    expect(create).not.toHaveBeenCalled();
    isEditable = true;
    await wait(5);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('counts a version that existed already as stored', async () => {
    create.mockResolvedValue(answer(false));
    edit();
    await wait(30);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('tries again after a failure, and forgets no edit made during a request', async () => {
    create.mockRejectedValueOnce(new Error('Down'));
    edit();
    await wait(5);
    await wait(5);
    expect(create).toHaveBeenCalledTimes(2);

    let finish = () => {};
    create.mockReturnValueOnce(new Promise((done) => (finish = () => done(answer(true)))));
    edit();
    await wait(5);
    edit();
    finish();
    await wait(5);
    expect(create).toHaveBeenCalledTimes(4);
  });

  it('starts the interval again when a version was asked for', async () => {
    await wait(3);
    edit();
    await scheduler.flushNow();
    expect(create).toHaveBeenCalledTimes(1);
    edit();
    await wait(4.9);
    expect(create).toHaveBeenCalledTimes(1);
    await wait(0.1);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('leaves no timer and no listener behind', async () => {
    const off = vi.spyOn(page, 'off');
    edit();
    scheduler.stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(off).toHaveBeenCalledWith('update', expect.any(Function));
    await scheduler.flushNow();
    await wait(30);
    expect(create).not.toHaveBeenCalled();
  });

  it('uses the given clock and timers', async () => {
    let run = () => {};
    let time = 0;
    const clearTimer = vi.fn();
    const other = new VersionSnapshotScheduler({
      client,
      doc: page,
      isEditable: () => true,
      intervalMs: 10,
      now: () => time,
      setTimeoutImpl: (callback, delayMs) => {
        expect(delayMs).toBe(10);
        run = callback;
        return 7 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutImpl: clearTimer,
    });
    other.start();
    edit();
    time = 10;
    run();
    expect(create).toHaveBeenCalledTimes(1);
    other.stop();
    expect(clearTimer).toHaveBeenCalledWith(7);
  });
});
