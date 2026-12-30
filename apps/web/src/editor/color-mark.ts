import { Mark, mergeAttributes } from '@tiptap/core';
import { isInlineColor } from '@notnote/editor';

const HIGHLIGHT = 'highlight-';

/** Reads the color from our own HTML, or from the class in an export of Notion. */
export function colorOfElement(element: HTMLElement): string | null {
  const classColor = [...element.classList]
    .find((name) => name.startsWith(HIGHLIGHT))
    ?.slice(HIGHLIGHT.length);
  const color = element.dataset['color'] ?? classColor;
  return isInlineColor(color) ? color : null;
}

/**
 * A color of the text or behind it, as in Notion: a text has one of them, so the value is the same
 * as `RichTextAnnotations.color`. The name is stored, and the theme decides how it looks.
 */
export const ColorMark = Mark.create({
  name: 'color',
  addAttributes: () => ({
    color: {
      default: null,
      parseHTML: colorOfElement,
      renderHTML: (attributes: Record<string, unknown>) => ({ 'data-color': attributes['color'] }),
    },
  }),
  parseHTML: () =>
    ['span[data-color]', 'mark'].map((tag) => ({
      tag,
      getAttrs: (dom: HTMLElement) => (colorOfElement(dom) === null ? false : null),
    })),
  renderHTML: ({ HTMLAttributes }) => ['span', mergeAttributes(HTMLAttributes), 0],
});
