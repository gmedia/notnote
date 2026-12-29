import { useState } from 'react';
import type { FormEvent } from 'react';
import { isValidStubSubject } from '../api.js';
import type { ShellStore } from '../shell-store.js';
import type { ShellState } from '../shell-state.js';
import { RenameWorkspaceForm } from './rename-workspace-form.js';

interface WorkspaceSwitcherProps {
  readonly state: ShellState;
  readonly store: ShellStore;
}

function SubjectForm(props: { readonly initialSubject: string; readonly store: ShellStore }) {
  const [draftSubject, setDraftSubject] = useState(props.initialSubject);
  const [validationMessage, setValidationMessage] = useState<string | null>(null);

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (!isValidStubSubject(draftSubject)) {
      setValidationMessage('Enter a non-empty subject without spaces or a stub: prefix');
      return;
    }
    setValidationMessage(null);
    void props.store.changeSubject(draftSubject);
  };

  return (
    <form onSubmit={handleSubmit}>
      <label htmlFor="stub-subject-input">Stub user subject</label>
      <input
        id="stub-subject-input"
        type="text"
        value={draftSubject}
        onChange={(event) => setDraftSubject(event.currentTarget.value)}
      />
      <button type="submit">Switch user</button>
      {validationMessage !== null ? <p className="nn-form-error">{validationMessage}</p> : null}
    </form>
  );
}

function CreateWorkspaceForm(props: { readonly store: ShellStore; readonly disabled: boolean }) {
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [validationMessage, setValidationMessage] = useState<string | null>(null);

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (
      name.trim() === '' ||
      slug.trim() === '' ||
      name.includes('\u0000') ||
      slug.includes('\u0000')
    ) {
      setValidationMessage('Name and slug must be non-blank');
      return;
    }
    setValidationMessage(null);
    void props.store.createWorkspace({ name, slug }).then((ok) => {
      if (ok) {
        setName('');
        setSlug('');
      }
    });
  };

  return (
    <form aria-label="Create workspace" onSubmit={handleSubmit}>
      <label htmlFor="new-workspace-name">New workspace name</label>
      <input
        id="new-workspace-name"
        type="text"
        value={name}
        onChange={(event) => setName(event.currentTarget.value)}
      />
      <label htmlFor="new-workspace-slug">New workspace slug</label>
      <input
        id="new-workspace-slug"
        type="text"
        value={slug}
        onChange={(event) => setSlug(event.currentTarget.value)}
      />
      <button type="submit" disabled={props.disabled}>
        Create workspace
      </button>
      {validationMessage !== null ? <p className="nn-form-error">{validationMessage}</p> : null}
    </form>
  );
}

export function WorkspaceSwitcher({ state, store }: WorkspaceSwitcherProps) {
  const selectedWorkspace = state.workspaces.find(
    (workspace) => workspace.id === state.selectedWorkspaceId,
  );

  return (
    <div className="nn-workspace-switcher">
      <SubjectForm key={state.subject} initialSubject={state.subject} store={store} />
      {state.workspacesStatus === 'loading' ? (
        <div role="status" data-state="workspaces-loading">
          Loading workspaces...
        </div>
      ) : null}
      {state.workspacesStatus === 'error' ? (
        <div>
          <div role="alert" data-state="workspaces-error">
            {state.workspacesError}
          </div>
          <button type="button" onClick={() => void store.loadWorkspaces()}>
            Retry workspaces
          </button>
        </div>
      ) : null}
      {state.workspacesStatus === 'ready' && state.workspaces.length === 0 ? (
        <p data-state="workspaces-empty">No workspaces yet</p>
      ) : null}
      {state.workspacesStatus === 'ready' && state.workspaces.length > 0 ? (
        <div>
          <label htmlFor="workspace-switcher">Workspace</label>
          <select
            id="workspace-switcher"
            value={state.selectedWorkspaceId ?? ''}
            onChange={(event) => void store.selectWorkspace(event.currentTarget.value)}
          >
            {state.workspaces.map((workspace) => (
              <option value={workspace.id} key={workspace.id}>
                {workspace.name}
              </option>
            ))}
          </select>
        </div>
      ) : null}
      {selectedWorkspace !== undefined ? (
        <RenameWorkspaceForm
          key={selectedWorkspace.id}
          currentName={selectedWorkspace.name}
          disabled={state.mutationStatus === 'pending'}
          onRename={(name) => store.renameWorkspace(selectedWorkspace.id, name)}
        />
      ) : null}
      <CreateWorkspaceForm store={store} disabled={state.mutationStatus === 'pending'} />
    </div>
  );
}
