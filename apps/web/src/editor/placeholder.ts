import { Extension } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import type { EditorState } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

export interface Placeholder {
  readonly pos: number;
  readonly node: ProseMirrorNode;
  readonly text: string;
}

/** The hint for the empty block with the cursor, or null. */
export function placeholderFor({ selection }: EditorState): Placeholder | null {
  const { $from, empty } = selection;
  const { parent, depth } = $from;
  if (!empty || depth === 0 || !parent.isTextblock || parent.content.size > 0) return null;
  const placeholder = (text: string): Placeholder => ({
    pos: $from.before(),
    node: parent,
    text,
  });
  if (parent.type.name === 'heading')
    return placeholder(`Heading ${String(parent.attrs['level'])}`);
  if (parent.type.name !== 'paragraph') return null;
  const isLead = $from.index(depth - 1) === 0;
  switch (isLead ? $from.node(depth - 1).type.name : '') {
    case 'toggle':
      return placeholder('Toggle');
    case 'taskItem':
      return placeholder('To-do');
    case 'listItem':
      return placeholder('List');
    case 'blockquote':
      return placeholder('Quote');
    case 'tableCell':
    case 'tableHeader':
      return null;
    default:
      // A column has no room for a whole sentence.
      return $from.node(depth - 1).type.name === 'column'
        ? placeholder("Press '/' for blocks")
        : placeholder("Write something, or press '/' for blocks");
  }
}

export const PlaceholderText = Extension.create({
  name: 'placeholderText',
  addProseMirrorPlugins() {
    const { editor } = this;
    return [
      new Plugin({
        props: {
          decorations: (state) => {
            const found = editor.options.editable ? placeholderFor(state) : null;
            if (found === null) return null;
            const { pos, node, text } = found;
            const attributes = { class: 'nn-empty', 'data-placeholder': text };
            const decoration = Decoration.node(pos, pos + node.nodeSize, attributes);
            return DecorationSet.create(state.doc, [decoration]);
          },
        },
      }),
    ];
  },
});
