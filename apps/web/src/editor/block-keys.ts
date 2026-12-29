import { Extension } from '@tiptap/core';
import type { Editor } from '@tiptap/core';
import { duplicateBlockCommand, moveBlockCommand } from './block-commands.js';
import { selectedBlock } from './block-tree.js';
import type { Block } from './block-tree.js';

/** Returns true also when nothing changes, so that the browser does not use the keys. */
function onBlock(editor: Editor, run: (block: Block) => void): boolean {
  const block = selectedBlock(editor.state);
  if (block !== null) run(block);
  return true;
}

export const BlockKeys = Extension.create({
  name: 'blockKeys',
  // Before the lists and the tables, which also use the arrow keys and Enter.
  priority: 1050,
  addKeyboardShortcuts() {
    const { editor } = this;
    return {
      'Mod-Shift-ArrowUp': () => onBlock(editor, (block) => moveBlockCommand(editor, block, 'up')),
      'Mod-Shift-ArrowDown': () =>
        onBlock(editor, (block) => moveBlockCommand(editor, block, 'down')),
      'Mod-d': () => onBlock(editor, (block) => duplicateBlockCommand(editor, block)),
      'Mod-Enter': () => {
        const block = selectedBlock(editor.state, true);
        if (block?.node.type.name !== 'taskItem') return false;
        const { tr } = editor.state;
        const checked = block.node.attrs['checked'] !== true;
        editor.view.dispatch(tr.setNodeAttribute(block.pos, 'checked', checked));
        return true;
      },
    };
  },
});
