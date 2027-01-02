import { getSchema } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { describe, expect, it } from 'vitest';
import { documentToBlocks } from '@notnote/editor';
import { MARK_NAMES, NODE_NAMES, SCHEMA_VERSION, documentSchema } from '../../src/editor/schema.js';
import { FULL_DOCUMENT, build } from './documents.js';

/** The schema before this one, which many stored pages were made with. */
const firstSchema = getSchema([StarterKit.configure({ undoRedo: false })]);

const defaultsOf = (attrs: object | null | undefined): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(attrs ?? {}).map(([name, spec]) => [
      name,
      (spec as { default?: unknown }).default,
    ]),
  );

describe('document schema', () => {
  it('has exactly the nodes and marks of the lists', () => {
    const schema = documentSchema();
    expect(Object.keys(schema.nodes).sort()).toEqual([...NODE_NAMES].sort());
    expect(Object.keys(schema.marks).sort()).toEqual([...MARK_NAMES].sort());
    expect(SCHEMA_VERSION).toBe(4);
  });

  it.each([
    ['tableOfContents', []],
    ['breadcrumb', []],
    ['equation', ['expression']],
    ['video', ['src', 'caption']],
    ['audio', ['src', 'caption']],
    ['pdf', ['src', 'name']],
  ])('has the block %s without content, and with null where nothing is stored', (name, attrs) => {
    const type = documentSchema().nodes[name];
    expect(type?.isBlock).toBe(true);
    expect(type?.isAtom).toBe(true);
    expect(type?.isLeaf).toBe(true);
    expect(type?.create().attrs).toEqual(Object.fromEntries(attrs.map((attr) => [attr, null])));
  });

  it('keeps every node of the first version with the same content and attributes', () => {
    const { nodes } = documentSchema();
    for (const [name, type] of Object.entries(firstSchema.nodes)) {
      expect(nodes[name]?.spec.content, name).toBe(type.spec.content);
      expect(defaultsOf(nodes[name]?.spec.attrs), name).toEqual(defaultsOf(type.spec.attrs));
    }
  });

  it('keeps every mark of the first version with the same attributes', () => {
    const { marks } = documentSchema();
    for (const [name, type] of Object.entries(firstSchema.marks)) {
      expect(defaultsOf(marks[name]?.spec.attrs), name).toEqual(defaultsOf(type.spec.attrs));
      expect(marks[name]?.spec.excludes, name).toBe(type.spec.excludes);
    }
  });

  it('is known to the export: only a mention loses something', () => {
    const page = build(FULL_DOCUMENT);
    const used = new Set<string>(['doc']);
    page.descendants((node) => {
      used.add(node.type.name);
      for (const { type } of node.marks) used.add(type.name);
    });
    expect([...used].sort()).toEqual([...NODE_NAMES, ...MARK_NAMES].sort());
    expect([...documentToBlocks(page.toJSON()).unsupported]).toEqual([['mention', 1]]);
  });
});
