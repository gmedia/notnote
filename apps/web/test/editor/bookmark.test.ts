// @vitest-environment jsdom
import type { Editor } from '@tiptap/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  bookmarkDisplay,
  insertBookmark,
  readBookmark,
  updateBookmark,
} from '../../src/editor/bookmark.js';
import { createPageReader } from '../../src/editor/page-editor.js';
import { doc, other, outline, p } from './documents.js';
import { closePages, openPage, pageOf } from './yjs-pages.js';

afterEach(closePages);

const UNSAFE = [
  'javascript:alert(1)',
  ' JaVaScRiPt:alert(1)',
  'java\nscript:alert(1)',
  'data:text/html,<script>alert(1)</script>',
  'vbscript:x',
  'file:///etc/passwd',
  'ftp://example.com/',
  'mailto:a@example.com',
  'a@example.com',
  '/relative',
  'two words',
  '',
];
const bookmark = (attrs: Record<string, unknown>) => other('bookmark', attrs)();
const open = (attrs: Record<string, unknown>, editable = true): Editor =>
  openPage(pageOf(doc(bookmark(attrs), p('x'))), editable);
const input = (url: string, title = '', description = '') => ({ url, title, description });

describe('the address of a bookmark', () => {
  it.each(UNSAFE)('is refused: %j', (url) => {
    expect(readBookmark(input(url, 'Title'))).toBeNull();
  });

  it.each([
    ['https://example.com/a?b=c#d', 'https://example.com/a?b=c#d'],
    [' http://example.com ', 'http://example.com/'],
    ['example.com/a', 'https://example.com/a'],
  ])('is read: %j', (typed, url) => {
    expect(readBookmark(input(typed))).toEqual({ url, title: null, description: null });
  });

  it('comes with texts without the space around them', () => {
    expect(readBookmark(input('https://example.com/', ' A ', ' B '))).toMatchObject({
      title: 'A',
      description: 'B',
    });
  });
});

describe('what a bookmark shows', () => {
  it('is its title and host, or the host alone', () => {
    const url = 'https://docs.example.com:8080/a';
    expect(bookmarkDisplay({ url, title: 'Docs', description: 'All of it' })).toEqual({
      href: url,
      title: 'Docs',
      description: 'All of it',
      place: 'docs.example.com:8080',
    });
    expect(bookmarkDisplay({ url, title: null })).toMatchObject({ title: 'docs.example.com' });
  });

  it('is never a link for an address that is not of the web', () => {
    for (const url of [...UNSAFE, null, 5]) expect(bookmarkDisplay({ url }).href).toBeNull();
    expect(bookmarkDisplay({ url: 'javascript:x' }).place).toContain('javascript:x');
  });
});

describe('the card of a bookmark', () => {
  const linkIn = (root: ParentNode) => root.querySelector<HTMLAnchorElement>('a');

  it('opens the address in a new tab that learns nothing about this one', () => {
    const { dom } = open({
      url: 'https://example.com/a',
      title: 'Example',
      description: 'Text',
    }).view;
    const link = linkIn(dom);
    expect(link?.getAttribute('href')).toBe('https://example.com/a');
    expect(link?.target).toBe('_blank');
    expect(link?.rel.split(' ')).toEqual(expect.arrayContaining(['noopener', 'noreferrer']));
    expect(link?.getAttribute('referrerpolicy')).toBe('no-referrer');
    for (const text of ['Example', 'Text', 'example.com'])
      expect(link?.textContent).toContain(text);
  });

  it.each(['javascript:alert(1)', 'data:text/html,x', 'relative'])(
    'of %s has no link, also in copied HTML, and can be edited',
    (url) => {
      const editor = open({ url, title: 'Bad' });
      expect(linkIn(editor.view.dom)).toBeNull();
      expect(editor.view.dom.textContent).toContain(url);
      expect(editor.view.dom.querySelector('[aria-label="Edit bookmark Bad"]')).not.toBeNull();
      expect(editor.getHTML()).not.toContain('href');
    },
  );

  it('has controls that only work where the page can be edited', () => {
    const editor = open({ url: 'https://example.com/', title: 'Example' });
    const remove = editor.view.dom.querySelector<HTMLButtonElement>(
      '[aria-label="Remove bookmark Example"]',
    );
    editor.setEditable(false);
    expect(remove?.disabled).toBe(true);
    editor.setEditable(true);
    remove?.click();
    expect(outline(editor.state.doc)).toEqual(['paragraph x']);
    editor.commands.undo();
    expect(outline(editor.state.doc)).toEqual(['bookmark', 'paragraph x']);
  });

  it('is a safe link with its title for a reader', () => {
    const read = (attrs: Record<string, unknown>): HTMLElement => {
      const element = document.createElement('div');
      createPageReader(element, pageOf(doc(bookmark(attrs))).getXmlFragment('content'));
      return element;
    };
    const safe = read({ url: 'https://example.com/', title: 'Example' });
    expect(linkIn(safe)?.getAttribute('href')).toBe('https://example.com/');
    expect(safe.textContent).toContain('Example');
    expect(safe.textContent).not.toContain('not supported');
    const unsafe = read({ url: 'javascript:alert(1)' });
    expect(linkIn(unsafe)).toBeNull();
    expect(unsafe.textContent).toContain('javascript:alert(1)');
  });
});

describe('inserting and changing a bookmark', () => {
  const attrs = { url: 'https://example.com/', title: 'Example', description: null };

  it('replaces an empty line, leaves the cursor below, and is one step of undo', () => {
    const editor = openPage(pageOf(doc(p('a'), p())));
    editor.commands.setTextSelection(4);
    expect(insertBookmark(editor, 4, attrs)).toBe(true);
    expect(outline(editor.state.doc)).toEqual(['paragraph a', 'bookmark', 'paragraph']);
    expect(editor.state.doc.child(1).attrs).toEqual(attrs);
    expect(editor.state.selection.$from.parent).toBe(editor.state.doc.child(2));
    editor.commands.undo();
    expect(outline(editor.state.doc)).toEqual(['paragraph a', 'paragraph']);
  });

  it('changes the block only while it is the same', () => {
    const editor = open(attrs);
    const block = { pos: 0, node: editor.state.doc.child(0) };
    expect(updateBookmark(editor, block, { ...attrs, title: 'New' })).toBe(true);
    expect(editor.state.doc.child(0).attrs['title']).toBe('New');
    expect(updateBookmark(editor, block, { ...attrs, title: 'Late' })).toBe(false);
    expect(editor.state.doc.child(0).attrs['title']).toBe('New');
  });
});
