import { useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { isValidStubSubject } from '../api.js';
import { Icon } from './icons.js';
import { ImportPanel } from './import-panel.js';
import { Modal } from './modal.js';

function SubjectForm(props: {
  readonly initialSubject: string;
  readonly onSwitch: (subject: string) => void;
}): ReactElement {
  const [draftSubject, setDraftSubject] = useState(props.initialSubject);
  const [validationMessage, setValidationMessage] = useState<string | null>(null);

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (!isValidStubSubject(draftSubject)) {
      setValidationMessage('Enter a non-empty subject without spaces or a stub: prefix');
      return;
    }
    setValidationMessage(null);
    props.onSwitch(draftSubject);
  };

  return (
    <form aria-label="Stub login" onSubmit={handleSubmit} className="nn-field-row">
      <div className="nn-field">
        <label htmlFor="stub-subject-input">Stub user subject</label>
        <input
          className="nn-input"
          id="stub-subject-input"
          type="text"
          value={draftSubject}
          onChange={(event) => setDraftSubject(event.currentTarget.value)}
        />
      </div>
      <button type="submit" className="nn-button">
        Switch user
      </button>
      {validationMessage !== null ? <p className="nn-form-error">{validationMessage}</p> : null}
    </form>
  );
}

export interface SettingsDialogProps {
  readonly isOpen: boolean;
  readonly workspaceId: string | null;
  readonly subject: string;
  readonly onSwitchUser: (subject: string) => void;
  readonly onImported: () => void;
  readonly onClose: () => void;
}

export function SettingsDialog(props: SettingsDialogProps): ReactElement {
  return (
    <Modal
      isOpen={props.isOpen}
      labelledBy="nn-settings-title"
      className="nn-settings"
      onClose={props.onClose}
    >
      <header className="nn-modal-header">
        <h2 id="nn-settings-title">Settings</h2>
        <button
          type="button"
          className="nn-icon-button"
          aria-label="Close settings"
          onClick={props.onClose}
        >
          <Icon name="close" />
        </button>
      </header>
      <SubjectForm
        key={props.subject}
        initialSubject={props.subject}
        onSwitch={(subject) => {
          props.onClose();
          props.onSwitchUser(subject);
        }}
      />
      {props.workspaceId !== null ? (
        <>
          <h3>Import from Notion</h3>
          <ImportPanel
            key={`import:${props.workspaceId}:${props.subject}`}
            workspaceId={props.workspaceId}
            subject={props.subject}
            onImported={props.onImported}
          />
        </>
      ) : null}
    </Modal>
  );
}
