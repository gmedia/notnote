import { Extension } from '@tiptap/core';
import { Fragment, Slice } from '@tiptap/pm/model';
import type { Schema } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import { normalizePastedHtml } from './html-paste.js';
import { parseMarkdown } from './markdown-blocks.js';
import { looksLikeMarkdown } from './markdown-syntax.js';

/** Reads Markdown as content to insert. Text at its start or end joins the text at the cursor. */
export function markdownSlice(schema: Schema, markdown: string): Slice {
  const nodes = parseMarkdown(markdown).map((json) => schema.nodeFromJSON(json));
  const open = (node: { readonly type: { readonly name: string } } | undefined): number =>
    node?.type.name === 'paragraph' ? 1 : 0;
  return new Slice(Fragment.from(nodes), open(nodes[0]), open(nodes.at(-1)));
}

/** Text from a code editor has HTML that only has its colors. */
function isPlainText(data: DataTransfer): boolean {
  return data.getData('text/html') === '' || data.types.includes('vscode-editor-data');
}

export const PasteStructure = Extension.create({
  name: 'pasteStructure',
  // Before the code block, which would take every text from VS Code as code.
  priority: 1050,
  addProseMirrorPlugins() {
    return [
      new Plugin({
        props: {
          transformPastedHTML: normalizePastedHtml,
          handlePaste: (view, { clipboardData }) => {
            if (!view.editable || clipboardData === null || !isPlainText(clipboardData))
              return false;
            const { $from } = view.state.selection;
            const text = clipboardData.getData('text/plain');
            if ($from.parent.type.spec.code || !looksLikeMarkdown(text)) return false;
            const vscode = clipboardData.getData('vscode-editor-data');
            if (vscode !== '' && !vscode.includes('"markdown"')) return false;
            const { tr, schema } = view.state;
            tr.replaceSelection(markdownSlice(schema, text)).setMeta('uiEvent', 'paste');
            view.dispatch(tr.scrollIntoView());
            return true;
          },
        },
      }),
    ];
  },
});
