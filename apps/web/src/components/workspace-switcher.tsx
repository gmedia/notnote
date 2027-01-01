import { useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import type { ShellStore } from '../shell-store.js';
import type { ShellState } from '../shell-state.js';
import type { WorkspaceDto } from '../types.js';
import { Icon } from './icons.js';
import { Menu } from './menu.js';
import type { MenuItem } from './menu.js';
import { Modal } from './modal.js';
import { RenameWorkspaceForm } from './rename-workspace-form.js';

export type WorkspaceDialog = 'create' | 'rename';

interface WorkspaceSwitcherProps {
  readonly state: ShellState;
  readonly store: ShellStore;
  /** The open dialog, so that the app can open one from its empty state too. */
  readonly dialog?: WorkspaceDialog | null;
  readonly onDialogChange?: (dialog: WorkspaceDialog | null) => void;
  readonly onImportMarkdown?: () => void;
}

function CreateWorkspaceForm(props: {
  readonly store: ShellStore;
  readonly disabled: boolean;
  readonly onCreated: () => void;
}): ReactElement {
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
        props.onCreated();
      }
    });
  };

  return (
    <form aria-label="Create workspace" onSubmit={handleSubmit} className="nn-dialog-form">
      <div className="nn-field">
        <label htmlFor="new-workspace-name">New workspace name</label>
        <input
          className="nn-input"
          data-autofocus
          id="new-workspace-name"
          type="text"
          value={name}
          onChange={(event) => setName(event.currentTarget.value)}
        />
      </div>
      <div className="nn-field">
        <label htmlFor="new-workspace-slug">New workspace slug</label>
        <input
          className="nn-input"
          id="new-workspace-slug"
          type="text"
          value={slug}
          onChange={(event) => setSlug(event.currentTarget.value)}
        />
      </div>
      {validationMessage !== null ? <p className="nn-form-error">{validationMessage}</p> : null}
      <button type="submit" className="nn-button nn-button-primary" disabled={props.disabled}>
        Create workspace
      </button>
    </form>
  );
}

function WorkspaceMark({ name }: { readonly name: string }): ReactElement {
  return (
    <span className="nn-workspace-mark" aria-hidden="true">
      {Array.from(name.trim())[0]?.toLocaleUpperCase() ?? '?'}
    </span>
  );
}

function menuItems(
  state: ShellState,
  store: ShellStore,
  selected: WorkspaceDto | undefined,
  open: (dialog: WorkspaceDialog) => void,
  onImportMarkdown: (() => void) | undefined,
): readonly MenuItem[] {
  const choices = state.workspaces.map((workspace) => ({
    id: workspace.id,
    dataId: workspace.id,
    checked: workspace.id === state.selectedWorkspaceId,
    onSelect: () => {
      if (workspace.id !== state.selectedWorkspaceId) void store.selectWorkspace(workspace.id);
    },
    label: (
      <>
        <WorkspaceMark name={workspace.name} />
        <span className="nn-workspace-name">{workspace.name}</span>
        {workspace.id === state.selectedWorkspaceId ? <Icon name="check" /> : null}
      </>
    ),
  }));
  const create: MenuItem = {
    id: 'create',
    label: (
      <>
        <Icon name="plus" />
        New workspace
      </>
    ),
    onSelect: () => open('create'),
  };
  if (selected === undefined) return [...choices, create];
  const rename: MenuItem = {
    id: 'rename',
    label: (
      <>
        <Icon name="pencil" />
        Rename workspace
      </>
    ),
    onSelect: () => open('rename'),
  };
  const items = [...choices, rename, create];
  if (onImportMarkdown !== undefined) {
    items.push({
      id: 'import-markdown',
      startsGroup: true,
      label: (
        <>
          <Icon name="download" />
          <span>Import Markdown</span>
        </>
      ),
      onSelect: onImportMarkdown,
    });
  }
  return items;
}

export function WorkspaceSwitcher(props: WorkspaceSwitcherProps): ReactElement {
  const { state, store } = props;
  const [ownDialog, setOwnDialog] = useState<WorkspaceDialog | null>(null);
  const dialog = props.dialog === undefined ? ownDialog : props.dialog;
  const setDialog = (next: WorkspaceDialog | null): void => {
    setOwnDialog(next);
    props.onDialogChange?.(next);
  };
  const selectedWorkspace = state.workspaces.find(
    (workspace) => workspace.id === state.selectedWorkspaceId,
  );
  const hasWorkspaces = state.workspacesStatus === 'ready' && state.workspaces.length > 0;
  const triggerName = selectedWorkspace?.name ?? 'Workspaces';
  const error =
    state.mutationError !== null ? (
      <div role="alert" data-state="mutation-error" className="nn-alert">
        {state.mutationError}
      </div>
    ) : null;

  return (
    <div className="nn-workspace-switcher">
      {state.workspacesStatus === 'loading' ? (
        <div role="status" data-state="workspaces-loading" className="nn-muted nn-sidebar-note">
          Loading workspaces...
        </div>
      ) : null}
      {state.workspacesStatus === 'error' ? (
        <div className="nn-sidebar-note">
          <div role="alert" data-state="workspaces-error">
            {state.workspacesError}
          </div>
          <button type="button" className="nn-button" onClick={() => void store.loadWorkspaces()}>
            Retry workspaces
          </button>
        </div>
      ) : null}
      {state.workspacesStatus === 'ready' && state.workspaces.length === 0 ? (
        <p data-state="workspaces-empty" className="nn-muted nn-sidebar-note">
          No workspaces yet
        </p>
      ) : null}
      <Menu
        label="Workspaces"
        keepMounted
        triggerClassName="nn-workspace-trigger"
        // The ID exists only with a workspace to show, so that a wait for it means "loaded".
        triggerProps={{
          id: hasWorkspaces ? 'workspace-switcher' : undefined,
          'data-workspace-id': state.selectedWorkspaceId ?? undefined,
        }}
        trigger={
          <>
            <WorkspaceMark name={triggerName} />
            <span className="nn-workspace-name">{triggerName}</span>
            <Icon name="chevronsUpDown" />
          </>
        }
        items={menuItems(state, store, selectedWorkspace, setDialog, props.onImportMarkdown)}
      />
      {selectedWorkspace !== undefined ? (
        <Modal
          isOpen={dialog === 'rename'}
          labelledBy="nn-rename-workspace-title"
          onClose={() => setDialog(null)}
        >
          <h2 id="nn-rename-workspace-title">Rename this workspace</h2>
          <RenameWorkspaceForm
            key={selectedWorkspace.id}
            currentName={selectedWorkspace.name}
            disabled={state.mutationStatus === 'pending'}
            onRename={async (name) => {
              const ok = await store.renameWorkspace(selectedWorkspace.id, name);
              if (ok) setDialog(null);
              return ok;
            }}
          />
          {dialog === 'rename' ? error : null}
        </Modal>
      ) : null}
      <Modal
        isOpen={dialog === 'create'}
        labelledBy="nn-create-workspace-title"
        onClose={() => setDialog(null)}
      >
        <h2 id="nn-create-workspace-title">New workspace</h2>
        <CreateWorkspaceForm
          store={store}
          disabled={state.mutationStatus === 'pending'}
          onCreated={() => setDialog(null)}
        />
        {dialog === 'create' ? error : null}
      </Modal>
    </div>
  );
}
