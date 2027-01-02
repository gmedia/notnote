import { useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { formatRequestError, isValidStubSubject } from '../api.js';
import type { SessionProfile } from '../auth-client.js';
import { useAction } from '../use-action.js';
import type { WorkspaceMember } from '../workspace-admin-client.js';
import { ApiTokensSection } from './api-tokens-section.js';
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

function AccountSection(props: {
  readonly user: SessionProfile;
  readonly onSignOut?: (() => Promise<void>) | undefined;
}): ReactElement {
  const { user, onSignOut } = props;
  const signingOut = useAction(formatRequestError, '[data-testid="sign-out"]');
  return (
    <section aria-labelledby="nn-account-title" className="nn-admin nn-account">
      <h3 id="nn-account-title">Account</h3>
      <div className="nn-member-row">
        <span className="nn-member-label">
          <span className="nn-member-name">{user.displayName}</span>
          {user.email === null ? null : <span className="nn-member-id">{user.email}</span>}
        </span>
        {onSignOut === undefined ? null : (
          <button
            type="button"
            data-testid="sign-out"
            disabled={signingOut.isPending}
            onClick={() => void signingOut.run(onSignOut)}
          >
            Sign out
          </button>
        )}
      </div>
      {signingOut.error !== null ? (
        <div role="alert" data-testid="sign-out-error">
          {signingOut.error}
        </div>
      ) : null}
    </section>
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
  readonly sessionUser?: SessionProfile | null;
  readonly onSignOut?: () => Promise<void>;
  /** `true` unless it is set. A session decides who the user is, so the form has no use then. */
  readonly showStubLogin?: boolean;
  readonly onSwitchUser: (subject: string) => void;
  readonly onImported: () => void;
  readonly onClose: () => void;
}

export function SettingsDialog(props: SettingsDialogProps): ReactElement {
  const sessionUser = props.sessionUser ?? null;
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
      {sessionUser !== null ? (
        <AccountSection user={sessionUser} onSignOut={props.onSignOut} />
      ) : null}
      {props.showStubLogin !== false ? (
        <SubjectForm
          key={props.subject}
          initialSubject={props.subject}
          onSwitch={(subject) => {
            props.onClose();
            props.onSwitchUser(subject);
          }}
        />
      ) : null}
      <ApiTokensSection subject={props.subject} isOpen={props.isOpen} />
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
