import { Node, mergeAttributes } from '@tiptap/core';
import { LINK_ATTRIBUTES } from './bookmark.js';
import { BREADCRUMB_LABEL } from './breadcrumb.js';
import { createEquationView } from './equation.js';
import { textOf } from './file-blocks.js';
import { createMediaView } from './media-view.js';
import { mediaDisplay, plainMedia } from './media.js';
import type { MediaType } from './media.js';
import { storedAttributes } from './planned-blocks.js';
import { createTableOfContentsView } from './table-of-contents.js';

/** A list of the headings. The page stores only where it is. */
export const TableOfContents = Node.create({
  name: 'tableOfContents',
  group: 'block',
  atom: true,
  parseHTML: () => [{ tag: 'div[data-type="tableOfContents"]' }],
  renderHTML: ({ HTMLAttributes }) => [
    'div',
    mergeAttributes(HTMLAttributes, { 'data-type': 'tableOfContents', class: 'nn-toc' }),
    'Table of contents',
  ],
  addNodeView() {
    return ({ editor, node }) => createTableOfContentsView(editor, node);
  },
});

/** The path of the page. Its view is in `BreadcrumbViews`, which knows the pages. */
export const Breadcrumb = Node.create({
  name: 'breadcrumb',
  group: 'block',
  atom: true,
  parseHTML: () => [{ tag: 'div[data-type="breadcrumb"]' }],
  renderHTML: ({ HTMLAttributes }) => [
    'div',
    mergeAttributes(HTMLAttributes, { 'data-type': 'breadcrumb', class: 'nn-breadcrumb' }),
    BREADCRUMB_LABEL,
  ],
});

const EQUATION_BLOCK = {
  name: 'equation',
  attributes: ['expression'],
} as const;

/** A formula in TeX. Outside of the editor it is its source. */
export const Equation = Node.create({
  name: EQUATION_BLOCK.name,
  group: 'block',
  atom: true,
  addAttributes: () => storedAttributes(EQUATION_BLOCK.attributes),
  parseHTML: () => [{ tag: 'div[data-type="equation"]' }],
  renderHTML: ({ node, HTMLAttributes }) => [
    'div',
    mergeAttributes(HTMLAttributes, { 'data-type': 'equation', class: 'nn-equation' }),
    ['code', textOf(node.attrs, 'expression') || 'Empty equation'],
  ],
  renderText: ({ node }) => textOf(node.attrs, 'expression'),
  addNodeView() {
    return ({ editor, node, getPos }) => createEquationView(editor, node, getPos);
  },
});

/** Outside of the editor it is a link, so that copied HTML loads nothing and runs no viewer. */
function createMediaNode(block: { readonly name: MediaType; readonly attributes: string[] }) {
  const { name, attributes } = block;
  return Node.create({
    name,
    group: 'block',
    atom: true,
    addAttributes: () => storedAttributes(attributes),
    parseHTML: () => [{ tag: `div[data-type="${name}"]` }],
    renderHTML: ({ node, HTMLAttributes }) => {
      const { src, title, problem } = mediaDisplay(name, node.attrs);
      const own = mergeAttributes(HTMLAttributes, { 'data-type': name, class: 'nn-media' });
      if (src === null) return ['div', own, `${title}: ${problem}`];
      return ['div', own, ['a', { href: src, ...LINK_ATTRIBUTES }, title]];
    },
    renderText: ({ node }) => plainMedia(name, node.attrs),
    addNodeView() {
      return ({ editor, node, getPos }) => createMediaView(editor, name, node, getPos);
    },
  });
}

export const Video = createMediaNode({
  name: 'video',
  attributes: ['src', 'caption'],
});

export const Audio = createMediaNode({
  name: 'audio',
  attributes: ['src', 'caption'],
});

export const Pdf = createMediaNode({
  name: 'pdf',
  attributes: ['src', 'name'],
});
