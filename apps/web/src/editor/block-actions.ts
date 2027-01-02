import type { Editor } from '@tiptap/core';
import { NodeSelection } from '@tiptap/pm/state';
import { deleteBlockCommand } from './block-commands.js';
import { CONTROL_CLASS, createControl } from './view-controls.js';

/** Says in a transaction that the user wants to edit the selected block in its form. */
export const EDIT_BLOCK = 'editBlock';

export interface BlockActions {
  readonly dom: HTMLElement;
  /** Tells a screen reader which block the buttons are for. */
  readonly nameBlock: (name: string) => void;
}

/** The buttons of a block without text. They are hidden and off in a page that is read-only. */
export function createBlockActions(editor: Editor, getPos: () => number | undefined): BlockActions {
  const edit = createControl('', CONTROL_CLASS);
  edit.textContent = 'Edit';
  edit.addEventListener('click', () => {
    const pos = getPos();
    if (pos === undefined || !editor.isEditable) return;
    const { tr } = editor.state;
    tr.setSelection(NodeSelection.create(tr.doc, pos)).setMeta(EDIT_BLOCK, true);
    editor.view.dispatch(tr);
  });
  const remove = createControl('', CONTROL_CLASS);
  remove.textContent = 'Remove';
  remove.addEventListener('click', () => {
    const pos = getPos();
    const node = pos === undefined ? null : editor.state.doc.nodeAt(pos);
    if (pos !== undefined && node !== null) deleteBlockCommand(editor, { pos, node });
  });
  const dom = document.createElement('span');
  dom.className = 'nn-block-actions';
  for (const control of [edit, remove]) {
    control.disabled = !editor.options.editable;
    control.addEventListener('mousedown', (event) => event.preventDefault());
    dom.append(control);
  }
  const nameBlock = (name: string): void => {
    edit.setAttribute('aria-label', `Edit ${name}`);
    remove.setAttribute('aria-label', `Remove ${name}`);
  };
  return { dom, nameBlock };
}
