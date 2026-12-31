// @vitest-environment jsdom
import type { Editor } from '@tiptap/core';
import type * as Y from 'yjs';
import { afterEach, describe, expect, it } from 'vitest';
import { createAnchor, findAnchors } from '../src/comments/anchor.js';
import type { CommentAnchor } from '../src/comments/types.js';
import { LOCAL_LOOKUP_MS, showCommentHighlights } from '../src/editor/comment-highlights.js';
import { doc, p, text } from './editor/documents.js';
import { bytesOf, closePages, connect, copyOf, openPage, pageOf } from './editor/yjs-pages.js';

afterEach(closePages);

const fragmentOf = (ydoc: Y.Doc): Y.XmlFragment => ydoc.getXmlFragment('content');

/** The place of the first occurrence of `word` in the editor. */
function rangeOf(editor: Editor, word: string): { from: number; to: number } {
  let from = -1;
  editor.state.doc.descendants((node, pos) => {
    const at = node.isText ? (node.text?.indexOf(word) ?? -1) : -1;
    if (from < 0 && at >= 0) from = pos + at;
  });
  if (from < 0) throw new Error(`No "${word}"`);
  return { from, to: from + word.length };
}

function open(...lines: readonly string[]) {
  const ydoc = pageOf(doc(...lines.map((line) => p(text(line)))));
  return { ydoc, editor: openPage(ydoc) };
}

function anchorOn(editor: Editor, ydoc: Y.Doc, word: string): CommentAnchor {
  const anchor = createAnchor(editor.state.doc, fragmentOf(ydoc), rangeOf(editor, word));
  if (anchor === null) throw new Error('No anchor');
  return anchor;
}

/** The text that the anchor covers now, or null. */
function covered(editor: Editor, ydoc: Y.Doc, anchor: CommentAnchor): string | null {
  const range = findAnchors(editor.state.doc, fragmentOf(ydoc), new Map([['t', anchor]])).get('t');
  return range === undefined ? null : editor.state.doc.textBetween(range.from, range.to, '\n');
}

describe('the place of a thread in the text', () => {
  it('is a short ID of the characters and the quoted text', () => {
    const { ydoc, editor } = open('alpha beta gamma');
    const anchor = anchorOn(editor, ydoc, 'beta');
    expect(anchor.quote).toBe('beta');
    expect(anchor.id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
  });

  it('follows its text when others write before, inside and after it', () => {
    const first = open('alpha beta gamma', 'omega beta');
    const anchor = anchorOn(first.editor, first.ydoc, 'beta');
    const other = copyOf(first.ydoc);
    const theirs = openPage(other);
    connect(first.ydoc, other);
    theirs.commands.insertContentAt(1, 'news: ');
    theirs.commands.insertContentAt(rangeOf(theirs, 'beta').from + 2, 'XY');
    expect(covered(first.editor, first.ydoc, anchor)).toBe('beXYta');
    // The other "beta" further down is not taken for it.
    const range = findAnchors(
      first.editor.state.doc,
      fragmentOf(first.ydoc),
      new Map([['t', anchor]]),
    ).get('t');
    expect(range?.from).toBe(rangeOf(first.editor, 'beXYta').from);
  });

  it('is found in a second editor that loaded the page later', () => {
    const first = open('alpha beta gamma');
    const anchor = anchorOn(first.editor, first.ydoc, 'beta');
    first.editor.commands.insertContentAt(1, 'zero ');
    const later = copyOf(first.ydoc);
    expect(covered(openPage(later), later, anchor)).toBe('beta');
  });

  it('is gone when its text was deleted, also when the deletion came from another person', () => {
    const first = open('alpha beta gamma');
    const anchor = anchorOn(first.editor, first.ydoc, 'beta');
    const other = copyOf(first.ydoc);
    const theirs = openPage(other);
    connect(first.ydoc, other);
    theirs.commands.deleteRange(rangeOf(theirs, 'beta'));
    expect(covered(first.editor, first.ydoc, anchor)).toBeNull();
  });

  it('is found again at the start of a block whose characters an edit created anew', () => {
    const { ydoc, editor } = open('intro', 'beta gamma tail');
    const anchor = anchorOn(editor, ydoc, 'beta');
    editor.commands.setTextSelection(rangeOf(editor, 'gamma').from);
    editor.commands.toggleHeading({ level: 1 });
    expect(covered(editor, ydoc, anchor)).toBe('beta');
  });

  it('does not move to the same word elsewhere when its text is deleted', () => {
    const { ydoc, editor } = open('New beta start.', 'alpha beta gamma');
    const range = rangeOf(editor, 'beta gamma');
    const anchor = createAnchor(editor.state.doc, fragmentOf(ydoc), {
      from: range.from,
      to: range.from + 'beta'.length,
    }) as CommentAnchor;
    editor.commands.deleteRange({ from: range.from, to: range.from + 'beta '.length });
    expect(covered(editor, ydoc, anchor)).toBeNull();
  });

  it('is not guessed when the same text now stands in two places', () => {
    const { ydoc, editor } = open('alpha beta gamma');
    const anchor = anchorOn(editor, ydoc, 'beta');
    editor.commands.deleteRange(rangeOf(editor, 'beta'));
    editor.commands.insertContentAt(editor.state.doc.content.size, [
      p(text('alpha beta gamma')),
      p(text('alpha beta gamma')),
    ]);
    expect(covered(editor, ydoc, anchor)).toBeNull();
  });

  it('is found by its quote when an edit created the characters anew', () => {
    const { ydoc, editor } = open('alpha beta gamma', 'delta');
    const anchor = anchorOn(editor, ydoc, 'beta gamma');
    editor.commands.setTextSelection(1);
    editor.commands.toggleHeading({ level: 1 });
    expect(covered(editor, ydoc, anchor)).toBe('beta gamma');
    // A second copy makes the quote ambiguous, so nothing is highlighted rather than the wrong one.
    editor.commands.deleteRange(rangeOf(editor, 'beta gamma'));
    editor.commands.insertContentAt(editor.state.doc.content.size, 'beta gamma and beta gamma');
    expect(covered(editor, ydoc, anchor)).toBeNull();
  });

  it('covers a selection across blocks', () => {
    const { ydoc, editor } = open('first line', 'second line');
    const range = { from: rangeOf(editor, 'line').from, to: rangeOf(editor, 'second').to };
    const anchor = createAnchor(editor.state.doc, fragmentOf(ydoc), range);
    expect(anchor?.quote).toBe('line\nsecond');
    expect(anchor && covered(editor, ydoc, anchor)).toBe('line\nsecond');
  });

  it('cuts a long quote at the limit of the API without breaking an emoji', () => {
    const { ydoc, editor } = open(`${'a'.repeat(499)}😀 tail`);
    const range = { from: 1, to: editor.state.doc.content.size - 1 };
    const anchor = createAnchor(editor.state.doc, fragmentOf(ydoc), range);
    expect(anchor?.quote).toBe('a'.repeat(499));
  });
});

describe('the cost of looking quotes up', () => {
  // A Yjs ID that nobody has, so only the quote can be looked up.
  const lost = (quote: string, before: number, after = 1): CommentAnchor => ({
    id: `p1_0_0_0_0_${before.toString(36)}_${after.toString(36)}`,
    quote,
  });
  const cpuMs = (run: () => void): number => {
    const started = process.cpuUsage();
    run();
    const { user, system } = process.cpuUsage(started);
    return (user + system) / 1000;
  };

  it('stays limited for a thousand threads with a quote that is everywhere', () => {
    const { ydoc, editor } = open('a'.repeat(50_000), 'the needle');
    const kept = anchorOn(editor, ydoc, 'needle');
    const same = Array.from({ length: 1000 }, () => lost('aaa', 1));
    const different = Array.from({ length: 1000 }, (_, i) => lost('aaa', i + 1, i + 1));
    const long = Array.from({ length: 1000 }, (_, i) =>
      lost('a'.repeat(500 - (i % 400)), i + 1, 1),
    );
    for (const hostile of [same, different, long]) {
      // The thread that resolves by its ID comes last, after the budget is used up.
      const anchors = new Map([...hostile, kept].map((anchor, i) => [`t${i}`, anchor]));
      let found = new Map<string, unknown>();
      const spent = cpuMs(() => {
        found = findAnchors(editor.state.doc, fragmentOf(ydoc), anchors);
      });
      expect(spent).toBeLessThan(1000);
      expect([...found.keys()]).toEqual(['t1000']);
    }
  }, 30_000);

  it('still finds a few hundred quotes on a large page', () => {
    const words = Array.from({ length: 300 }, (_, i) => `word${i}x`);
    const { ydoc, editor } = open(
      ...words.map((word) => `${'lorem ipsum '.repeat(28)}${word} dolor sit amet`),
    );
    const anchors = new Map(words.map((word) => [word, anchorOn(editor, ydoc, word)]));
    // A page written anew has none of the old characters, so each quote has to be looked up.
    const found = findAnchors(editor.state.doc, fragmentOf(pageOf(editor.getJSON())), anchors);
    expect(found.size).toBe(words.length);
  }, 30_000);
});

describe('the highlight of commented text', () => {
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  it('is only a decoration and follows changes of others', async () => {
    const first = open('alpha beta gamma');
    const anchor = anchorOn(first.editor, first.ydoc, 'beta');
    const before = bytesOf(first.ydoc);
    const missing: string[][] = [];
    const shown = showCommentHighlights(
      first.editor,
      () => fragmentOf(first.ydoc),
      () => ({
        anchors: new Map([['t1', anchor]]),
        activeId: null,
        onMissing: (ids) => missing.push([...ids]),
        onSelect: () => {},
      }),
    );
    await settle();
    const mark = (): string | null | undefined =>
      first.editor.view.dom.querySelector('[data-comment-thread="t1"]')?.textContent;
    expect(mark()).toBe('beta');
    expect(bytesOf(first.ydoc)).toBe(before);
    expect(first.editor.getHTML()).not.toContain('comment');

    const other = copyOf(first.ydoc);
    const theirs = openPage(other);
    connect(first.ydoc, other);
    theirs.commands.insertContentAt(1, 'news: ');
    await settle();
    expect(mark()).toBe('beta');

    theirs.commands.deleteRange(rangeOf(theirs, 'beta'));
    await settle();
    expect(mark()).toBeUndefined();
    expect(missing.at(-1)).toEqual(['t1']);
    shown.stop();
  });

  it('looks the text up once after typing stops, and moves the highlight until then', async () => {
    const { ydoc, editor } = open('alpha beta gamma');
    const anchor = anchorOn(editor, ydoc, 'beta');
    let lookups = 0;
    const shown = showCommentHighlights(
      editor,
      () => fragmentOf(ydoc),
      () => ({
        anchors: new Map([['t1', anchor]]),
        activeId: null,
        onMissing: () => (lookups += 1),
        onSelect: () => {},
      }),
    );
    await settle();
    expect(lookups).toBe(1);
    for (const letter of 'typed') editor.commands.insertContentAt(1, letter);
    await settle();
    expect(lookups).toBe(1);
    expect(editor.view.dom.querySelector('.nn-commented')?.textContent).toBe('beta');
    await new Promise((resolve) => setTimeout(resolve, LOCAL_LOOKUP_MS + 50));
    expect(lookups).toBe(2);
    shown.stop();
  });
});
