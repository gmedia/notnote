import type { ReactElement } from 'react';
import type { Editor } from '@tiptap/core';
import { activeLink, setLinkAddress } from '../../editor/inline-commands.js';
import { readLinkInput } from '../../editor/links.js';
import { AddressForm } from './address-form.js';

interface LinkFormProps {
  readonly editor: Editor;
  readonly onClose: () => void;
}

export function LinkForm({ editor, onClose }: LinkFormProps): ReactElement {
  return (
    <AddressForm
      label="Link address"
      testId="link-form"
      address={{
        label: 'Link to',
        value: activeLink(editor)?.href ?? '',
        placeholder: 'https://example.com',
      }}
      submitLabel="Save link"
      error="Enter a web address or an email address."
      onSubmit={(value) => {
        const href = readLinkInput(value);
        if (href === null) return false;
        setLinkAddress(editor, href);
        onClose();
        return true;
      }}
      onClose={() => {
        onClose();
        editor.view.focus();
      }}
    />
  );
}
