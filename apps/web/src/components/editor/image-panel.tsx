import { useState } from 'react';
import type { ReactElement } from 'react';
import type { Editor } from '@tiptap/core';
import { deleteBlockCommand } from '../../editor/block-commands.js';
import { selectedBlock } from '../../editor/block-tree.js';
import { blockElement } from '../../editor/drop-target.js';
import { imageUrl } from '../../editor/links.js';
import { insertImage, selectedImage, updateImage } from '../../editor/slash-commands.js';
import { AddressForm } from './address-form.js';
import { textBox, useFloating } from './use-editor.js';

interface ImagePanelProps {
  readonly editor: Editor;
  /** A new image was chosen in the menu, and its address is missing. */
  readonly isInserting: boolean;
  readonly onInserted: () => void;
}

const stringOf = (value: unknown): string => (typeof value === 'string' ? value : '');

/** Asks for the address and the description of an image, for a new one and for the selected one. */
export function ImagePanel(props: ImagePanelProps): ReactElement | null {
  const { editor, isInserting, onInserted } = props;
  const [editedPos, setEditedPos] = useState<number | null>(null);
  const selected = editor.isEditable ? selectedImage(editor) : null;
  const isEditing = selected !== null && editedPos === selected.from;
  const { ref, style } = useFloating<HTMLDivElement>({
    anchor: () => {
      if (selected !== null) {
        return blockElement(editor.view, selected.from)?.getBoundingClientRect() ?? null;
      }
      const { from } = editor.state.selection;
      return textBox(editor, from, from);
    },
    prefer: 'below',
  });
  if (!editor.isEditable || (!isInserting && selected === null)) return null;

  const close = (): void => {
    setEditedPos(null);
    onInserted();
    editor.view.focus();
  };
  const save = (address: string, alt: string): boolean => {
    const src = imageUrl(address);
    if (src === null) return false;
    const attrs = { src, alt: alt.trim() === '' ? null : alt.trim() };
    if (isInserting) insertImage(editor, attrs);
    else updateImage(editor, attrs);
    setEditedPos(null);
    onInserted();
    return true;
  };
  const values = isInserting ? undefined : selected?.node.attrs;
  return (
    <div ref={ref} className="nn-floating nn-panel" style={style}>
      {isInserting || isEditing ? (
        <AddressForm
          key={isInserting ? 'new' : editedPos}
          label="Image"
          testId="image-form"
          address={{
            label: 'Image address',
            value: stringOf(values?.['src']),
            placeholder: 'https://example.com/photo.jpg',
          }}
          text={{
            label: 'Alternative text',
            value: stringOf(values?.['alt']),
            placeholder: 'What the image shows',
          }}
          submitLabel={isInserting ? 'Insert image' : 'Save image'}
          error="Enter an address that starts with https:// or http://."
          onSubmit={save}
          onClose={close}
        />
      ) : (
        <div role="toolbar" aria-label="Image" data-testid="image-toolbar">
          <button type="button" onClick={() => setEditedPos(selected?.from ?? null)}>
            Edit image
          </button>
          <button
            type="button"
            onClick={() => {
              const block = selectedBlock(editor.state, true);
              if (block !== null) deleteBlockCommand(editor, block);
            }}
          >
            Delete image
          </button>
        </div>
      )}
    </div>
  );
}
