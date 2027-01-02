import type { ReactElement } from 'react';
import type { Editor } from '@tiptap/core';
import { insertBookmark, readBookmark, updateBookmark } from '../../editor/bookmark.js';
import { textOf } from '../../editor/file-blocks.js';
import type { TrackedPlace } from '../../editor/insert-blocks.js';
import { AddressForm } from './address-form.js';
import { useBlockForm } from './use-block-form.js';

interface BookmarkPanelProps {
  readonly editor: Editor;
  /** Where a new bookmark goes. Null while none was chosen in the menu. */
  readonly place: TrackedPlace | null;
  readonly onInserted: () => void;
}

const isBookmark = (name: string): boolean => name === 'bookmark';

/** Asks for the address and the texts of a bookmark, for a new one and for one in the page. */
export function BookmarkPanel(props: BookmarkPanelProps): ReactElement | null {
  const { editor, place, onInserted } = props;
  const form = useBlockForm({ editor, isFor: isBookmark, place, onEnd: onInserted });
  const { block, end } = form;
  if (!form.isOpen) return null;

  const save = (url: string, title: string, description: string): boolean => {
    const attrs = readBookmark({ url, title, description });
    if (attrs === null) return false;
    if (place !== null) insertBookmark(editor, place.pos, attrs);
    else if (block !== null) updateBookmark(editor, block, attrs);
    end();
    return true;
  };
  const values = block?.node.attrs ?? {};
  return (
    <div ref={form.ref} className="nn-floating nn-panel" style={form.style}>
      <AddressForm
        key={form.key}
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
