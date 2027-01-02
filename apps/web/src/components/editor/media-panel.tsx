import type { ReactElement } from 'react';
import type { Editor } from '@tiptap/core';
import { textOf } from '../../editor/file-blocks.js';
import { insertLeaf, updateLeaf } from '../../editor/insert-blocks.js';
import type { TrackedPlace } from '../../editor/insert-blocks.js';
import { MEDIA_LABELS, mediaText, readMedia } from '../../editor/media.js';
import type { MediaType } from '../../editor/media.js';
import { AddressForm } from './address-form.js';
import { useBlockForm } from './use-block-form.js';

interface MediaPanelProps {
  readonly editor: Editor;
  readonly type: MediaType;
  /** Where a new block goes. Null while none was chosen in the menu. */
  readonly place: TrackedPlace | null;
  readonly onInserted: () => void;
}

const FORMS = {
  video: {
    file: 'tour.mp4',
    text: 'Caption (optional)',
    isFor: (name: string) => name === 'video',
  },
  audio: {
    file: 'talk.mp3',
    text: 'Caption (optional)',
    isFor: (name: string) => name === 'audio',
  },
  pdf: { file: 'report.pdf', text: 'Name (optional)', isFor: (name: string) => name === 'pdf' },
} as const;

/** Asks for the address of a video, an audio or a PDF, for a new one and for one in the page. */
export function MediaPanel(props: MediaPanelProps): ReactElement | null {
  const { editor, type, place, onInserted } = props;
  const { file, text, isFor } = FORMS[type];
  const form = useBlockForm({ editor, isFor, place, onEnd: onInserted });
  const { block, end } = form;
  if (!form.isOpen) return null;

  const label = MEDIA_LABELS[type];
  const name = type === 'pdf' ? label : type;
  const save = (url: string, caption: string): boolean => {
    const attrs = readMedia(type, { url, text: caption });
    if (attrs === null) return false;
    if (place !== null) insertLeaf(editor, place.pos, type, attrs);
    else if (block !== null) updateLeaf(editor, block, attrs);
    end();
    return true;
  };
  const values = block?.node.attrs ?? {};
  return (
    <div ref={form.ref} className="nn-floating nn-panel" style={form.style}>
      <AddressForm
        key={form.key}
        label={label}
        testId={`${type}-form`}
        address={{
          label: `${label} address`,
          value: textOf(values, 'src'),
          placeholder: `https://example.com/${file}`,
        }}
        text={{ label: text, value: mediaText(type, values) }}
        submitLabel={place === null ? `Save ${name}` : `Insert ${name}`}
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
