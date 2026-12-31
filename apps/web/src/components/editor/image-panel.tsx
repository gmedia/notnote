import { useState } from 'react';
import type { ReactElement } from 'react';
import type { Editor } from '@tiptap/core';
import { deleteBlockCommand } from '../../editor/block-commands.js';
import { selectedBlock } from '../../editor/block-tree.js';
import { blockElement } from '../../editor/drop-target.js';
import { fileBlockState, textOf } from '../../editor/file-blocks.js';
import { chooseFiles, filesOf, insertFiles } from '../../editor/file-handling.js';
import { imageUrl } from '../../editor/links.js';
import { describeFileError } from '../../file-client.js';
import { insertImage, selectedImage, updateImage } from '../../editor/slash-commands.js';
import { AddressForm } from './address-form.js';
import { textBox, useFloating } from './use-editor.js';

interface ImagePanelProps {
  readonly editor: Editor;
  /** A new image was chosen in the menu, and its address is missing. */
  readonly isInserting: boolean;
  readonly onInserted: () => void;
}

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
  const files = filesOf(editor);
  const values = isInserting ? {} : (selected?.node.attrs ?? {});
  const state = fileBlockState(values, files?.pageId ?? '');
  const isUploaded = state.kind !== 'address' && state.kind !== 'empty';
  const save = (address: string, text: string): boolean => {
    const src = imageUrl(address);
    const alt = text.trim() === '' ? null : text.trim();
    if (isUploaded) updateImage(editor, { alt });
    else if (src === null) return false;
    else if (isInserting) insertImage(editor, { src, alt });
    else updateImage(editor, { src, alt });
    setEditedPos(null);
    onInserted();
    return true;
  };
  const upload = (): void => {
    close();
    chooseFiles((chosen) => void insertFiles(editor, chosen), { imagesOnly: true });
  };
  const download = (): void => {
    if (state.kind !== 'stored') return;
    files?.download(state.fileId, textOf(values, 'name') || 'image').catch((error: unknown) => {
      files.notify(`The image was not downloaded. ${describeFileError(error).message}`);
    });
  };
  return (
    <div ref={ref} className="nn-floating nn-panel" style={style}>
      {isInserting || isEditing ? (
        <AddressForm
          key={isInserting ? 'new' : editedPos}
          label="Image"
          testId="image-form"
          {...(isUploaded
            ? {}
            : {
                address: {
                  label: 'Image address',
                  value: textOf(values, 'src'),
                  placeholder: 'https://example.com/photo.jpg',
                },
              })}
          text={{
            label: 'Alternative text',
            value: textOf(values, 'alt'),
            placeholder: 'What the image shows',
          }}
          submitLabel={isInserting ? 'Insert image' : 'Save image'}
          error="Enter an address that starts with https:// or http://."
          onSubmit={save}
          onClose={close}
        >
          {isInserting && files?.canUpload === true ? (
            <button type="button" className="nn-upload-button" onClick={upload}>
              Upload image…
            </button>
          ) : null}
        </AddressForm>
      ) : (
        <div role="toolbar" aria-label="Image" data-testid="image-toolbar">
          <button type="button" onClick={() => setEditedPos(selected?.from ?? null)}>
            Edit image
          </button>
          {state.kind === 'stored' ? (
            <button type="button" onClick={download}>
              Download image
            </button>
          ) : null}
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
