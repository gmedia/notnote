import { describe, expect, it } from 'vitest';
import {
  activeHeadingIndex,
  outlineLabel,
  outlineOfDocument,
  readOutlineVisible,
  sameOutline,
  scrollBehaviorFor,
  writeOutlineVisible,
} from '../src/page-outline.js';
import { documentSchema } from '../src/editor/schema.js';
import { br, build, code, doc, h, other, p, text, toggle, ul, li } from './editor/documents.js';

const outlineOf = (...content: Parameters<typeof doc>) => outlineOfDocument(build(doc(...content)));

describe('outlineOfDocument', () => {
  it('lists headings with their level, text and position in reading order', () => {
    const page = build(doc(h(1, 'One'), p('body'), h(2, 'Two'), h(3, 'Three')));
    const headings = outlineOfDocument(page);
    expect(headings.map(({ level, text: value }) => ({ level, text: value }))).toEqual([
      { level: 1, text: 'One' },
      { level: 2, text: 'Two' },
      { level: 3, text: 'Three' },
    ]);
    for (const heading of headings) {
      const node = page.nodeAt(heading.pos);
      expect(node?.type.name).toBe('heading');
      expect(node?.textContent).toBe(heading.text);
    }
  });

  it('returns nothing for a page without headings', () => {
    expect(outlineOf(p('one'), p('two'))).toEqual([]);
    expect(outlineOfDocument(build(doc(p('only'))))).toEqual([]);
  });

  it('keeps plain text of marks, hard breaks and mentions, trimmed', () => {
    const headings = outlineOf(
      other('heading', { level: 2 })(
        text('  Hello', 'bold'),
        text(' world', 'italic'),
        br,
        other('mention', { id: '1', kind: 'page', label: 'Plan' })(),
        text('  '),
      ),
    );
    expect(headings[0]?.text).toBe('Hello world Plan');
    expect(outlineOf(other('heading', { level: 1 })(text(' \t ')))[0]?.text).toBe('');
  });

  it('finds headings in containers and records the toggles around them', () => {
    const page = build(
      doc(
        ul(li(p('lead'), h(2, 'in list'))),
        toggle(p('Toggle title'), h(2, 'inside toggle'), toggle(p('Inner'), h(3, 'deep'))),
        other('callout', { icon: '💡' })(h(2, 'in callout')),
        code('text', '# not a heading'),
      ),
    );
    const headings = outlineOfDocument(page);
    expect(headings.map(({ level, text: value }) => ({ level, text: value }))).toEqual([
      { level: 2, text: 'in list' },
      { level: 2, text: 'inside toggle' },
      { level: 3, text: 'deep' },
      { level: 2, text: 'in callout' },
    ]);
    expect(headings[0]?.toggles).toEqual([]);
    expect(headings[1]?.toggles).toHaveLength(1);
    expect(page.nodeAt(headings[1]?.toggles[0] ?? -1)?.type.name).toBe('toggle');
    expect(headings[2]?.toggles).toHaveLength(2);
    for (const pos of headings[2]?.toggles ?? []) {
      expect(page.nodeAt(pos)?.type.name).toBe('toggle');
    }
  });

  it('normalises invalid heading levels to 1 to 6', () => {
    const schema = documentSchema();
    const heading = (level: unknown) =>
      schema.node('doc', null, [schema.node('heading', { level }, [schema.text('x')])]);
    expect(outlineOfDocument(heading(0))[0]?.level).toBe(1);
    expect(outlineOfDocument(heading(9))[0]?.level).toBe(6);
    expect(outlineOfDocument(heading(2.9))[0]?.level).toBe(2);
    expect(outlineOfDocument(heading(Number.NaN))[0]?.level).toBe(1);
    expect(outlineOfDocument(heading('3'))[0]?.level).toBe(1);
  });

  it('uses a readable label for an empty heading', () => {
    expect(outlineLabel('')).toBe('Untitled heading');
    expect(outlineLabel('Title')).toBe('Title');
  });

  it('reads a page with 5,000 blocks', () => {
    const schema = documentSchema();
    const blocks = Array.from({ length: 5_000 }, (_, index) =>
      index % 500 === 0
        ? schema.node('heading', { level: 2 }, [schema.text(`Heading ${index}`)])
        : schema.node('paragraph', null, [schema.text('Some body text')]),
    );
    const headings = outlineOfDocument(schema.node('doc', null, blocks));
    expect(headings.map(({ level, text: value }) => ({ level, text: value }))).toEqual(
      Array.from({ length: 10 }, (_, index) => ({
        level: 2,
        text: `Heading ${index * 500}`,
      })),
    );
  });

  it('compares outlines and ignores positions that stay the same', () => {
    const first = outlineOf(h(1, 'One'), h(2, 'Two'));
    const second = outlineOf(h(1, 'One'), h(2, 'Two'));
    const changed = outlineOf(h(1, 'One'), h(2, 'Changed'));
    expect(sameOutline(first, second)).toBe(true);
    expect(sameOutline(first, changed)).toBe(false);
    expect(sameOutline(first, outlineOf(h(1, 'One')))).toBe(false);
  });
});

describe('activeHeadingIndex', () => {
  it('marks the last heading that reached the top, or the first visible one', () => {
    expect(activeHeadingIndex([10, 300, 700], 24)).toBe(0);
    expect(activeHeadingIndex([-100, 10, 300], 24)).toBe(1);
    expect(activeHeadingIndex([-300, -100, -10], 24)).toBe(2);
    expect(activeHeadingIndex([100, 300], -20)).toBe(0);
  });

  it('skips headings that are not rendered', () => {
    expect(activeHeadingIndex([null, 10, null, 300], 24)).toBe(1);
    expect(activeHeadingIndex([null, null], 24)).toBeNull();
    expect(activeHeadingIndex([], 24)).toBeNull();
  });
});

describe('scrollBehaviorFor', () => {
  it('uses instant scrolling when reduced motion is requested', () => {
    expect(scrollBehaviorFor(true)).toBe('auto');
    expect(scrollBehaviorFor(false)).toBe('smooth');
  });
});

describe('outline preference', () => {
  const storageWith = (initial: Readonly<Record<string, string>>) => {
    const data = new Map(Object.entries(initial));
    return {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => void data.set(key, value),
      data,
    };
  };

  it('starts open, remembers the choice, and survives a blocked storage', () => {
    const storage = storageWith({});
    expect(readOutlineVisible(storage)).toBe(true);
    writeOutlineVisible(storage, false);
    expect(readOutlineVisible(storage)).toBe(false);
    expect([...storage.data.entries()]).toEqual([['notnote.outline', 'hidden']]);
    writeOutlineVisible(storage, true);
    expect(readOutlineVisible(storage)).toBe(true);
    expect(readOutlineVisible(undefined)).toBe(true);
    const blocked = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    expect(readOutlineVisible(blocked)).toBe(true);
    expect(() => writeOutlineVisible(blocked, false)).not.toThrow();
  });
});
