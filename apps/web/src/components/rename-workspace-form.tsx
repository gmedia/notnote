import { useState } from 'react';
import type { FormEvent } from 'react';

export interface RenameWorkspaceFormProps {
  readonly currentName: string;
  readonly disabled: boolean;
  readonly onRename: (name: string) => Promise<boolean>;
}

export function RenameWorkspaceForm(props: RenameWorkspaceFormProps) {
  const [draft, setDraft] = useState(props.currentName);
  const [validationMessage, setValidationMessage] = useState<string | null>(null);

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (draft.trim() === '') {
      setValidationMessage('Workspace name must be non-blank');
      return;
    }
    setValidationMessage(null);
    void props.onRename(draft).then((ok) => {
      if (ok) setDraft((current) => (current === draft ? draft.trim() : current));
    });
  };

  return (
    <form aria-label="Rename workspace" onSubmit={handleSubmit}>
      <input
        aria-label="Workspace name"
        type="text"
        value={draft}
        onChange={(event) => setDraft(event.currentTarget.value)}
      />
      <button type="submit" disabled={props.disabled}>
        Rename workspace
      </button>
      {validationMessage !== null ? (
        <p role="alert" className="nn-form-error">
          {validationMessage}
        </p>
      ) : null}
    </form>
  );
}
