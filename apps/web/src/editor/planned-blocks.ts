import { Node, mergeAttributes } from '@tiptap/core';
import type { Attribute } from '@tiptap/core';

/**
 * Blocks that a later version will create. They are in the schema already, so that this version
 * keeps them when it meets them. They say what they are, and no menu offers them.
 */

function storedAttributes(names: readonly string[]): Record<string, Partial<Attribute>> {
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

function firstText(...values: readonly unknown[]): string | null {
  const text = values.find((value) => typeof value === 'string' && value !== '');
  return typeof text === 'string' ? text : null;
}

interface PlannedLeaf {
  readonly name: string;
  readonly label: string;
  readonly attributes: readonly string[];
  /** The attributes that a reader wants to see, the best one first. */
  readonly shown: readonly string[];
}

function plannedLeaf({ name, label, attributes, shown }: PlannedLeaf) {
  return Node.create({
    name,
    group: 'block',
    atom: true,
    addAttributes: () => storedAttributes(attributes),
    parseHTML: () => [{ tag: `div[data-type="${name}"]` }],
    renderHTML: ({ node, HTMLAttributes }) => {
      const text = firstText(...shown.map((attribute) => node.attrs[attribute]));
      const own = { 'data-type': name, class: 'nn-planned' };
      const content = `${label} (not supported yet)${text === null ? '' : `: ${text}`}`;
      return ['div', mergeAttributes(HTMLAttributes, own), content];
    },
  });
}

interface PlannedContainer {
  readonly name: string;
  readonly group?: string;
  readonly content: string;
  /** Shown above the content, which stays readable and editable. */
  readonly label?: string;
  readonly attributes?: readonly string[];
}

function plannedContainer({ name, group, content, label, attributes = [] }: PlannedContainer) {
  return Node.create({
    name,
    ...(group === undefined ? {} : { group }),
    content,
    defining: true,
    isolating: true,
    addAttributes: () => storedAttributes(attributes),
    parseHTML: () => [{ tag: `div[data-type="${name}"]` }],
    renderHTML: ({ HTMLAttributes }) => {
      const own = {
        'data-type': name,
        ...(label === undefined ? {} : { 'data-label': label, class: 'nn-planned' }),
      };
      return ['div', mergeAttributes(HTMLAttributes, own), 0];
    },
  });
}

export const Bookmark = plannedLeaf({
  name: 'bookmark',
  label: 'Bookmark',
  attributes: ['url', 'title', 'description'],
  shown: ['title', 'url'],
});

export const FileBlock = plannedLeaf({
  name: 'file',
  label: 'File',
  attributes: ['url', 'name'],
  shown: ['name', 'url'],
});

export const ChildPage = plannedLeaf({
  name: 'childPage',
  label: 'Page',
  attributes: ['pageId', 'title'],
  shown: ['title'],
});

export const Columns = plannedContainer({
  name: 'columns',
  group: 'block',
  content: 'column+',
  label: 'Columns (shown below each other)',
});

export const Column = plannedContainer({ name: 'column', content: 'block+' });

export const SyncedBlock = plannedContainer({
  name: 'syncedBlock',
  group: 'block',
  content: 'block+',
  label: 'Synced block (not synchronized yet)',
  attributes: ['sourceId'],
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
    firstText(node.attrs['label']) ?? 'Mention (not supported yet)',
  ],
  renderText: ({ node }) => firstText(node.attrs['label']) ?? '',
});
