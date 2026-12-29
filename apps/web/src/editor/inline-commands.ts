import { getMarkRange } from '@tiptap/core';
import type { Editor } from '@tiptap/core';
import { COLOR_NAMES, isInlineColor } from '@notnote/editor';
import type { InlineColor } from '@notnote/editor';

export const INLINE_FORMATS = [
  { id: 'bold', label: 'Toggle bold', keys: 'Mod+B' },
  { id: 'italic', label: 'Toggle italic', keys: 'Mod+I' },
  { id: 'underline', label: 'Toggle underline', keys: 'Mod+U' },
  { id: 'strike', label: 'Toggle strikethrough', keys: 'Mod+Shift+S' },
  { id: 'code', label: 'Toggle inline code', keys: 'Mod+E' },
] as const;

export type InlineFormat = (typeof INLINE_FORMATS)[number]['id'];

/** The focus of a chain comes with the next frame. A key that is pressed before would be lost. */
function focusText(editor: Editor): void {
  editor.view.focus();
}

export function toggleFormat(editor: Editor, format: InlineFormat): boolean {
  return editor.isEditable && editor.chain().focus().toggleMark(format).run();
}

export interface ColorChoice {
  /** Null takes the color away. */
  readonly color: InlineColor | null;
  readonly label: string;
}

const capitalized = (name: string): string => name.charAt(0).toUpperCase() + name.slice(1);

export const TEXT_COLORS: readonly ColorChoice[] = [
  { color: null, label: 'Default color' },
  ...COLOR_NAMES.map((name) => ({ color: name, label: `${capitalized(name)} text` })),
];

export const HIGHLIGHT_COLORS: readonly ColorChoice[] = COLOR_NAMES.map((name) => ({
  color: `${name}_background` as const,
  label: `${capitalized(name)} background`,
}));

export function setColor(editor: Editor, color: InlineColor | null): boolean {
  if (!editor.isEditable) return false;
  focusText(editor);
  const chain = editor.chain().focus();
  return (color === null ? chain.unsetMark('color') : chain.setMark('color', { color })).run();
}

export function activeColor(editor: Editor): InlineColor | null {
  const color: unknown = editor.getAttributes('color')['color'];
  return isInlineColor(color) ? color : null;
}

export interface ActiveLink {
  readonly href: string;
  readonly from: number;
  readonly to: number;
}

/** The link around the cursor, or the one that the selection starts in. */
export function activeLink({ state }: Editor): ActiveLink | null {
  const { link } = state.schema.marks;
  const { $from, empty, from } = state.selection;
  if (link === undefined) return null;
  // A selection that starts at the edge of a link belongs to the text after it.
  const $start = empty ? $from : state.doc.resolve(Math.min(from + 1, $from.end()));
  const range = getMarkRange($start, link);
  if (range === undefined) return null;
  const mark = state.doc.resolve(range.from).nodeAfter?.marks.find(({ type }) => type === link);
  const href: unknown = mark?.attrs['href'];
  return typeof href === 'string' ? { href, from: range.from, to: range.to } : null;
}

/** Links the selected text, changes the link at the cursor, or inserts the address as a link. */
export function setLinkAddress(editor: Editor, href: string): boolean {
  if (!editor.isEditable) return false;
  focusText(editor);
  const { empty } = editor.state.selection;
  const link = activeLink(editor);
  const chain = editor.chain().focus();
  if (empty && link === null) {
    const text = href.replace(/^mailto:/, '');
    chain.insertContent({ type: 'text', text, marks: [{ type: 'link', attrs: { href } }] });
    return chain.unsetMark('link').run();
  }
  if (empty && link !== null) chain.setTextSelection({ from: link.from, to: link.to });
  chain.setMark('link', { href });
  if (empty && link !== null) chain.setTextSelection(link.to);
  return chain.run();
}

export function removeLink(editor: Editor): boolean {
  const link = activeLink(editor);
  if (link === null || !editor.isEditable) return false;
  const { type } = editor.schema.marks['link']?.create() ?? {};
  if (type === undefined) return false;
  const { from, to, empty } = editor.state.selection;
  const start = empty ? link.from : Math.min(from, link.from);
  const end = empty ? link.to : Math.max(to, link.to);
  editor.view.dispatch(editor.state.tr.removeMark(start, end, type));
  editor.view.focus();
  return true;
}
