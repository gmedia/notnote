import { useEffect, useState } from 'react';
import type { CSSProperties, RefObject } from 'react';
import type { Editor } from '@tiptap/core';
import { NodeSelection } from '@tiptap/pm/state';
import type { Transaction } from '@tiptap/pm/state';
import { EDIT_BLOCK } from '../../editor/block-actions.js';
import { findAgain } from '../../editor/block-tree.js';
import type { Block } from '../../editor/block-tree.js';
import { blockElement } from '../../editor/drop-target.js';
import type { TrackedPlace } from '../../editor/insert-blocks.js';
import { textBox, useClickOutside, useFloating } from './use-editor.js';

interface BlockFormOptions {
  readonly editor: Editor;
  /** Whether the form is for blocks with this name. */
  readonly isFor: (name: string) => boolean;
  /** Where a new block goes. Null while none was chosen in the menu. */
  readonly place: TrackedPlace | null;
  readonly onEnd: () => void;
  /** Whether a click somewhere else must not close the form, because something would be lost. */
  readonly staysOpen?: () => boolean;
}

interface BlockForm {
  readonly isOpen: boolean;
  /** The block that is edited, or null for a new one. */
  readonly block: Block | null;
  /** Changes with what the form is about, so that it starts with the right values. */
  readonly key: string;
  readonly end: () => void;
  readonly ref: RefObject<HTMLDivElement | null>;
  readonly style: CSSProperties;
}

/** The form of a block without text: for a new one, or for the one whose `Edit` was pressed. */
export function useBlockForm(options: BlockFormOptions): BlockForm {
  const { editor, isFor, place, onEnd, staysOpen } = options;
  const [edited, setEdited] = useState<Block | null>(null);
  useEffect(() => {
    const onTransaction = ({ transaction }: { readonly transaction: Transaction }): void => {
      const { selection } = transaction;
      if (transaction.getMeta(EDIT_BLOCK) !== true) return;
      if (!(selection instanceof NodeSelection)) return;
      // Another form is for a block with another name, so this one closes.
      const { from, node } = selection;
      setEdited(isFor(node.type.name) ? { pos: from, node } : null);
    };
    editor.on('transaction', onTransaction);
    return () => {
      editor.off('transaction', onTransaction);
    };
  }, [editor, isFor]);
  useEffect(() => {
    if (place !== null) setEdited(null);
  }, [place]);

  const block = edited === null || place !== null ? null : findAgain(editor.state.doc, edited);
  const { ref, style } = useFloating<HTMLDivElement>({
    anchor: () => {
      if (place !== null) return textBox(editor, place.pos, place.pos);
      if (block === null) return null;
      return blockElement(editor.view, block.pos)?.getBoundingClientRect() ?? null;
    },
    prefer: 'below',
  });
  const isOpen = editor.isEditable && (place !== null || block !== null);
  const end = (): void => {
    setEdited(null);
    onEnd();
  };
  const onOutside = (): void => {
    if (staysOpen?.() !== true) end();
  };
  useClickOutside(ref, onOutside, isOpen);
  return { isOpen, block, key: place === null ? `edit ${edited?.pos}` : 'new', end, ref, style };
}
