import * as Y from 'yjs';
import { describe, expect, it, vi } from 'vitest';
import {
  SCHEMA_FIELD,
  SchemaGuard,
  inspectDocument,
  markNameOf,
  storeSchemaVersion,
} from '../../src/editor/schema-guard.js';
import type { Incompatibility } from '../../src/editor/schema-guard.js';
import { createDoc } from '../../src/safe-update.js';
import { FULL_DOCUMENT, doc, other, p, text } from './documents.js';
import { copyOf, pageOf } from './yjs-pages.js';

const unknownBlock = doc(p('before'), other('kanban', { view: 'x' })(p('inside')), p('after'));

describe('inspectDocument', () => {
  it('knows an empty page and a page with everything in the schema', () => {
    expect(inspectDocument(createDoc())).toBeNull();
    expect(inspectDocument(pageOf(FULL_DOCUMENT))).toBeNull();
  });

  it.each([
    ['a block', unknownBlock, 'kanban'],
    ['a node in a text', doc(p('a', other('formula', { tex: 'x' })())), 'formula'],
    ['a mark', doc(p(text('a', { type: 'comment', attrs: { id: 1 } }))), 'comment'],
    [
      'a mark that can overlap',
      doc(p(text('a', { type: 'comment--ABCDefgh', attrs: { id: 1 } }))),
      'comment',
    ],
    ['an attribute of a block', doc(other('paragraph', { indent: 2 })()), 'paragraph.indent'],
    [
      'an attribute of a mark',
      doc(p(text('a', { type: 'color', attrs: { color: 'red', tone: 1 } }))),
      'color.tone',
    ],
    [
      'a block of a later version beside the ones of this version',
      doc(other('equation', { expression: 'x' })(), other('whiteboard', { src: 'x' })()),
      'whiteboard',
    ],
    [
      'an attribute that a later version gives a video',
      doc(other('video', { src: 'https://example.com/a', start: 5 })()),
      'video.start',
    ],
    [
      'a block deep inside',
      doc(other('toggle')(p('a'), other('callout')(other('poll')()))),
      'poll',
    ],
  ])('finds %s that the schema does not know', (_name, json, name) => {
    expect(inspectDocument(pageOf(json))).toEqual({ kind: 'content', name });
  });

  it('finds an embed, text without a block and another shared type', () => {
    const embed = pageOf(doc(p('a')));
    const paragraph = embed.getXmlFragment('content').get(0) as Y.XmlElement;
    (paragraph.get(0) as Y.XmlText).insertEmbed(0, { image: 'x' });
    expect(inspectDocument(embed)).toEqual({ kind: 'content', name: 'embed' });
    const loose = createDoc();
    loose.getXmlFragment('content').insert(0, [new Y.XmlText('a')]);
    expect(inspectDocument(loose)?.kind).toBe('content');
  });

  it('ignores content that was deleted, formats that ended, and other parts of the document', () => {
    const page = pageOf(unknownBlock);
    page.getXmlFragment('content').delete(1, 1);
    expect(inspectDocument(page)).toBeNull();
    page.getXmlFragment('drafts').insert(0, [new Y.XmlElement('kanban')]);
    page.getMap('settings').set('99', true);
    expect(inspectDocument(page)).toBeNull();
    const formatted = pageOf(doc(p(text('abc', { type: 'comment', attrs: { id: 1 } }))));
    const content = (formatted.getXmlFragment('content').get(0) as Y.XmlElement).get(
      0,
    ) as Y.XmlText;
    content.format(0, 3, { comment: null });
    expect(inspectDocument(formatted)).toBeNull();
  });
});

describe('storeSchemaVersion', () => {
  it('stores each version once and accepts its own and older ones', () => {
    const page = createDoc();
    storeSchemaVersion(page, 1);
    storeSchemaVersion(page);
    const updates = vi.fn();
    page.on('update', updates);
    storeSchemaVersion(page);
    expect(updates).not.toHaveBeenCalled();
    expect(Object.keys(page.getMap(SCHEMA_FIELD).toJSON()).sort()).toEqual(['1', '4']);
    expect(inspectDocument(page)).toBeNull();
  });

  it('keeps the newest version when two tabs store different ones at the same time', () => {
    const a = createDoc();
    const b = createDoc();
    storeSchemaVersion(a, 4);
    storeSchemaVersion(b, 5);
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    expect(inspectDocument(a)).toEqual({ kind: 'version', version: 5 });
    expect(inspectDocument(b)).toEqual({ kind: 'version', version: 5 });
  });

  it('refuses a version that is no number', () => {
    const page = createDoc();
    page.getMap(SCHEMA_FIELD).set('next', true);
    expect(inspectDocument(page)?.kind).toBe('version');
  });
});

describe('SchemaGuard', () => {
  const watch = (page: Y.Doc) => {
    const events: string[] = [];
    let reason: Incompatibility | null = null;
    const guard = new SchemaGuard(page, (found) => {
      reason = found;
      events.push('guard');
    });
    page.getXmlFragment('content').observeDeep(() => events.push('observer'));
    return { guard, events, reason: () => reason };
  };

  it('reports before the observers run, and only once', () => {
    const page = createDoc();
    const { guard, events, reason } = watch(page);
    Y.applyUpdate(page, Y.encodeStateAsUpdate(pageOf(unknownBlock)));
    expect(events).toEqual(['guard', 'observer']);
    expect(reason()).toEqual({ kind: 'content', name: 'kanban' });
    expect(guard.incompatibility).toEqual(reason());
    Y.applyUpdate(page, Y.encodeStateAsUpdate(pageOf(unknownBlock)));
    expect(events.filter((event) => event === 'guard')).toHaveLength(1);
  });

  it('finds what one change adds to a known page', () => {
    const page = pageOf(FULL_DOCUMENT);
    const { events, reason } = watch(page);
    const newer = copyOf(page);
    const paragraph = newer.getXmlFragment('content').get(1) as Y.XmlElement;
    (paragraph.get(0) as Y.XmlText).format(0, 2, { comment: { id: 1 } });
    Y.applyUpdate(page, Y.encodeStateAsUpdate(newer));
    expect(events[0]).toBe('guard');
    expect(reason()).toEqual({ kind: 'content', name: 'comment' });
  });

  it('gets the version before the first change of a newer tab', () => {
    const page = createDoc();
    const { reason } = watch(page);
    const newer = createDoc();
    newer.on('update', (update: Uint8Array) => {
      Y.applyUpdate(page, update);
      if (page.getXmlFragment('content').length > 0) expect(reason()).not.toBeNull();
    });
    storeSchemaVersion(newer, 5);
    newer.getXmlFragment('content').insert(0, [new Y.XmlElement('paragraph')]);
    expect(reason()).toEqual({ kind: 'version', version: 5 });
  });

  it('says nothing about known changes, and nothing after it is stopped', () => {
    const page = createDoc();
    const { guard, events } = watch(page);
    Y.applyUpdate(page, Y.encodeStateAsUpdate(pageOf(FULL_DOCUMENT)));
    expect(events).toEqual(['observer']);
    guard.stop();
    Y.applyUpdate(page, Y.encodeStateAsUpdate(pageOf(unknownBlock)));
    expect(events).not.toContain('guard');
  });
});

it('reads the name of a mark that is stored with a hash', () => {
  expect(markNameOf('comment--ABCD+/g=')).toBe('comment');
  expect(markNameOf('bold')).toBe('bold');
});
