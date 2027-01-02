import { useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { isValidStubSubject } from '../api.js';
import type { WorkspaceMember } from '../workspace-admin-client.js';
import { Icon } from './icons.js';
import { ImportPanel } from './import-panel.js';
import { Modal } from './modal.js';
import { WorkspaceGroupsSection } from './workspace-groups-section.js';
import { WorkspaceMembersSection } from './workspace-members-section.js';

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

/** One list of members for both sections, so that a new member can join a group at once. */
function WorkspaceAdmin(props: {
  readonly isOpen: boolean;
  readonly workspaceId: string;
  readonly subject: string;
}): ReactElement {
  const [members, setMembers] = useState<readonly WorkspaceMember[] | null>(null);
  return (
    <>
      <WorkspaceMembersSection {...props} onMembersChange={setMembers} />
      <WorkspaceGroupsSection {...props} members={members} />
    </>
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
          <WorkspaceAdmin
            key={`admin:${props.workspaceId}:${props.subject}`}
            isOpen={props.isOpen}
            workspaceId={props.workspaceId}
            subject={props.subject}
          />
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
