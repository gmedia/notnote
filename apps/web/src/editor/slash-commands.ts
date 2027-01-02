import type { Editor } from '@tiptap/core';
import { NodeSelection, TextSelection } from '@tiptap/pm/state';
import { isInTable } from '@tiptap/pm/tables';
import { parseSlashTrigger } from '../slash-menu.js';
import type { SlashCommandId, SlashTrigger } from '../slash-menu.js';
import { kindOf } from './block-kinds.js';
import { selectedBlock } from './block-tree.js';
import { insertColumnsCommand } from './columns.js';
import { chooseFiles, insertFiles } from './file-handling.js';
import { insertBlocks, insertLeaf } from './insert-blocks.js';
import type { MediaType } from './media.js';
import { turnIntoCommand } from './block-commands.js';

const INACTIVE: SlashTrigger = { active: false, query: '', triggerLength: 0 };

/** The `/` before the cursor with the text after it. */
export function readTrigger({ state, isEditable }: Editor): SlashTrigger {
  const { $from, empty } = state.selection;
  // In code a slash is only a slash.
  if (!empty || !isEditable || $from.parent.type.spec.code) return INACTIVE;
  const text = state.doc.textBetween($from.start(), $from.pos, undefined, '\ufffc');
  return parseSlashTrigger(text);
}

function deleteTrigger(editor: Editor): void {
  const { active, triggerLength } = readTrigger(editor);
  if (!active) return;
  const { from } = editor.state.selection;
  editor.view.dispatch(editor.state.tr.delete(from - triggerLength, from));
}

export interface ImageAttributes {
  readonly src: string;
  readonly alt: string | null;
}

export function insertImage(editor: Editor, attrs: ImageAttributes): boolean {
  const { image } = editor.schema.nodes;
  return image !== undefined && insertBlocks(editor, [image.create(attrs)]);
}

function insertTable(editor: Editor): void {
  if (isInTable(editor.state)) return;
  const { $from } = editor.state.selection;
  const chain = editor.chain().focus();
  if ($from.parent.content.size > 0) {
    const below = $from.after();
    chain.insertContentAt(below, { type: 'paragraph' }).setTextSelection(below + 1);
  }
  chain.insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run();
}

/** Commands that need an answer first, from the user or the server. */
export type SlashRequest = 'image' | 'bookmark' | 'childPage' | 'equation' | MediaType;

/** Runs a command of the slash menu. Calls `onRequest` for one that needs an answer first. */
export function runSlashCommand(
  editor: Editor,
  id: SlashCommandId,
  onRequest: (request: SlashRequest) => void,
): void {
  if (editor.isDestroyed || !editor.isEditable) return;
  deleteTrigger(editor);
  switch (id) {
    case 'horizontalRule':
      editor.chain().focus().setHorizontalRule().run();
      return;
    case 'table':
      insertTable(editor);
      return;
    case 'columns2':
      insertColumnsCommand(editor, 2);
      return;
    case 'columns3':
      insertColumnsCommand(editor, 3);
      return;
    case 'image':
    case 'bookmark':
    case 'childPage':
    case 'equation':
    case 'video':
    case 'audio':
    case 'pdf':
      onRequest(id);
      return;
    case 'tableOfContents':
    case 'breadcrumb':
      insertLeaf(editor, editor.state.selection.from, id);
      return;
    case 'file':
      chooseFiles((files) => void insertFiles(editor, files));
      return;
    default: {
      const block = selectedBlock(editor.state, true);
      if (block === null) return;
      // The same command again takes the format away, as in the toolbar.
      const kind = kindOf(editor.state.doc, block) === id ? 'paragraph' : id;
      turnIntoCommand(editor, block, kind);
    }
  }
}

/** The selected image, or null. */
export function selectedImage({ state }: Editor): NodeSelection | null {
  const { selection } = state;
  return selection instanceof NodeSelection && selection.node.type.name === 'image'
    ? selection
    : null;
}

/** Without `src`, the image stays the same and only its description changes. */
export function updateImage(editor: Editor, attrs: Partial<ImageAttributes>): boolean {
  const selection = selectedImage(editor);
  if (selection === null || !editor.isEditable) return false;
  const { tr } = editor.state;
  tr.setNodeMarkup(selection.from, undefined, { ...selection.node.attrs, ...attrs });
  editor.view.dispatch(tr.setSelection(NodeSelection.create(tr.doc, selection.from)));
  editor.view.focus();
  return true;
}

/** Whether the selection is text that can get a format. */
export function hasSelectedText({ state }: Editor): boolean {
  const { selection } = state;
  if (!(selection instanceof TextSelection) || selection.empty) return false;
  if (selection.$from.parent.type.spec.code) return false;
  return state.doc.textBetween(selection.from, selection.to).trim() !== '';
}
