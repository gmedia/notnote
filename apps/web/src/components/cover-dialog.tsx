import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { coverUrlProblem } from '../cover-url.js';
import { Modal } from './modal.js';

export interface CoverDialogProps {
  readonly isOpen: boolean;
  /** The present address, or an empty text. */
  readonly initial: string;
  /** Resolves with the reason if the address was not stored. */
  readonly onSave: (url: string) => Promise<string | null>;
  readonly onClose: () => void;
}

function CoverForm(props: CoverDialogProps): ReactElement {
  const [url, setUrl] = useState(props.initial);
  const [problem, setProblem] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (isSaving) return;
    const value = url.trim();
    const invalid = coverUrlProblem(value);
    setProblem(invalid);
    if (invalid !== null) return;
    setIsSaving(true);
    const refused = await props.onSave(value);
    if (!mountedRef.current) return;
    setIsSaving(false);
    if (refused === null) props.onClose();
    else setProblem(refused);
  };

  return (
    <form noValidate className="nn-dialog-form" onSubmit={(event) => void submit(event)}>
      <h2 id="nn-cover-title">Cover image</h2>
      <div className="nn-field">
        <label htmlFor="nn-cover-url">Image address</label>
        <input
          id="nn-cover-url"
          className="nn-input"
          type="url"
          inputMode="url"
          data-autofocus
          autoComplete="off"
          placeholder="https://example.org/image.jpg"
          value={url}
          aria-invalid={problem !== null}
          aria-describedby="nn-cover-note"
          onChange={(event) => {
            setUrl(event.currentTarget.value);
            setProblem(null);
          }}
        />
      </div>
      <p id="nn-cover-note" className="nn-muted nn-cover-note">
        Everyone who reads this page contacts this address, so its server learns their IP address
        and when they read.
      </p>
      {problem !== null ? (
        <div role="alert" data-testid="cover-error">
          {problem}
        </div>
      ) : null}
      <div className="nn-dialog-actions">
        <button type="button" className="nn-button" onClick={props.onClose}>
          Cancel
        </button>
        <button type="submit" className="nn-button nn-button-primary" disabled={isSaving}>
          Save cover
        </button>
      </div>
    </form>
  );
}

export function CoverDialog(props: CoverDialogProps): ReactElement {
  return (
    <Modal isOpen={props.isOpen} labelledBy="nn-cover-title" onClose={props.onClose}>
      {props.isOpen ? <CoverForm {...props} /> : null}
    </Modal>
  );
}
