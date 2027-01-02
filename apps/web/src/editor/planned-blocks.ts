import { Node, mergeAttributes } from '@tiptap/core';
import type { Attribute } from '@tiptap/core';

/** Attributes that are null in old pages, and that keep their value when a block is copied. */
export function storedAttributes(names: readonly string[]): Record<string, Partial<Attribute>> {
  return Object.fromEntries(
    names.map((name) => {
      const key = `data-${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
      return [
        name,
        {
          default: null,
          parseHTML: (element: HTMLElement) => element.getAttribute(key),
          renderHTML: (attributes: Record<string, unknown>) => ({ [key]: attributes[name] }),
        },
      ];
    }),
  );
}

/**
 * A later version will create this block. It is in the schema already, so that this version keeps it
 * when it meets it. It says what it is, its content stays readable and editable, and no menu offers
 * it.
 */
export const SyncedBlock = Node.create({
  name: 'syncedBlock',
  group: 'block',
  content: 'block+',
  defining: true,
  isolating: true,
  addAttributes: () => storedAttributes(['sourceId']),
  parseHTML: () => [{ tag: 'div[data-type="syncedBlock"]' }],
  renderHTML: ({ HTMLAttributes }) => {
    const own = {
      'data-type': 'syncedBlock',
      'data-label': 'Synced block (not synchronized yet)',
      class: 'nn-planned',
    };
    return ['div', mergeAttributes(HTMLAttributes, own), 0];
  },
});

export const Mention = Node.create({
  name: 'mention',
  group: 'inline',
  inline: true,
  atom: true,
  addAttributes: () => storedAttributes(['id', 'kind', 'label']),
  parseHTML: () => [{ tag: 'span[data-type="mention"]' }],
  renderHTML: ({ node, HTMLAttributes }) => [
    'span',
    mergeAttributes(HTMLAttributes, { 'data-type': 'mention', class: 'nn-mention' }),
    labelOf(node.attrs) ?? 'Mention (not supported yet)',
  ],
  renderText: ({ node }) => labelOf(node.attrs) ?? '',
});

function labelOf(attrs: Readonly<Record<string, unknown>>): string | null {
  const label = attrs['label'];
  return typeof label === 'string' && label !== '' ? label : null;
}
