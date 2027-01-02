import { useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import type { Editor } from '@tiptap/core';
import { NodeSelection } from '@tiptap/pm/state';
import type { Transaction } from '@tiptap/pm/state';
import { findAgain } from '../../editor/block-tree.js';
import type { Block } from '../../editor/block-tree.js';
import {
  EDIT_BOOKMARK,
  insertBookmark,
  readBookmark,
  updateBookmark,
} from '../../editor/bookmark.js';
import { blockElement } from '../../editor/drop-target.js';
import { textOf } from '../../editor/file-blocks.js';
import type { TrackedPlace } from '../../editor/insert-blocks.js';
import { AddressForm } from './address-form.js';
import { textBox, useClickOutside, useFloating } from './use-editor.js';

interface BookmarkPanelProps {
  readonly editor: Editor;
  /** Where a new bookmark goes. Null while none was chosen in the menu. */
  readonly place: TrackedPlace | null;
  readonly onInserted: () => void;
}

/** Asks for the address and the texts of a bookmark, for a new one and for one in the page. */
export function BookmarkPanel(props: BookmarkPanelProps): ReactElement | null {
  const { editor, place, onInserted } = props;
  const [edited, setEdited] = useState<Block | null>(null);
  useEffect(() => {
    const onTransaction = ({ transaction }: { readonly transaction: Transaction }): void => {
      const { selection } = transaction;
      if (transaction.getMeta(EDIT_BOOKMARK) !== true) return;
      if (selection instanceof NodeSelection) {
        setEdited({ pos: selection.from, node: selection.node });
      }
    };
    editor.on('transaction', onTransaction);
    return () => {
      editor.off('transaction', onTransaction);
    };
  }, [editor]);
  useEffect(() => {
    if (place !== null) setEdited(null);
  }, [place]);

  const block = edited === null ? null : findAgain(editor.state.doc, edited);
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
    onInserted();
  };
  useClickOutside(ref, end, isOpen);
  if (!isOpen) return null;

  const save = (url: string, title: string, description: string): boolean => {
    const attrs = readBookmark({ url, title, description });
    if (attrs === null) return false;
    if (place !== null) insertBookmark(editor, place.pos, attrs);
    else if (block !== null) updateBookmark(editor, block, attrs);
    end();
    return true;
  };
  const values = place === null ? (block?.node.attrs ?? {}) : {};
  return (
    <div ref={ref} className="nn-floating nn-panel" style={style}>
      <AddressForm
        key={place === null ? `edit ${edited?.pos}` : 'new'}
        label="Bookmark"
        testId="bookmark-form"
        address={{
          label: 'Web address',
          value: textOf(values, 'url'),
          placeholder: 'https://example.com/article',
        }}
        text={{
          label: 'Title (optional)',
          value: textOf(values, 'title'),
          placeholder: 'The name of the site is used without one',
        }}
        description={{
          label: 'Description (optional)',
          value: textOf(values, 'description'),
        }}
        submitLabel={place === null ? 'Save bookmark' : 'Insert bookmark'}
        error="Enter an address that starts with https:// or http://."
        onSubmit={save}
        onClose={() => {
          end();
          editor.view.focus();
        }}
      />
    </div>
  );
}
