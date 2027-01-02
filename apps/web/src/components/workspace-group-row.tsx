import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { useAction } from '../use-action.js';
import { adminErrorMessage } from '../workspace-admin-client.js';
import type {
  WorkspaceAdminClient,
  WorkspaceGroup,
  WorkspaceMember,
} from '../workspace-admin-client.js';
import { ConfirmButton } from './confirm-button.js';
import { MemberLabel } from './workspace-members-section.js';

export const GROUPS_TITLE_ID = 'nn-groups-title';

/** The workspace members who can still join the group. */
export function groupCandidates(
  members: readonly WorkspaceMember[],
  group: WorkspaceGroup,
): readonly WorkspaceMember[] {
  const joined = new Set(group.members.map(({ userId }) => userId));
  return members.filter(({ userId }) => !joined.has(userId));
}

function candidatePrompt(members: readonly WorkspaceMember[] | null, count: number): string {
  if (members === null) return 'Members are not loaded';
  return count === 0 ? 'Every member is in this group' : 'Choose a member';
}

export interface WorkspaceGroupRowProps {
  readonly isOpen: boolean;
  readonly group: WorkspaceGroup;
  /** The members of the workspace, `null` before they are known. */
  readonly members: readonly WorkspaceMember[] | null;
  readonly openClient: () => WorkspaceAdminClient;
  readonly reload: () => Promise<void>;
  /** Takes the group out of the list at once and loads the list again. */
  readonly onDeleted: () => Promise<void>;
}

type RowMode = 'view' | 'renaming' | 'confirming';

export function WorkspaceGroupRow(props: WorkspaceGroupRowProps): ReactElement {
  const { group, members, openClient, reload } = props;
  const nameId = `nn-group-name-${group.id}`;
  const hintId = `nn-group-delete-hint-${group.id}`;
  const [mode, setMode] = useState<RowMode>('view');
  const [nameDraft, setNameDraft] = useState(group.name);
  const [chosenId, setChosenId] = useState('');
  const change = useAction(adminErrorMessage, `#${nameId}`, `#${GROUPS_TITLE_ID}`);
  const previousModeRef = useRef<RowMode>('view');
  const nameInputRef = useRef<HTMLInputElement>(null);
  const cancelDeleteRef = useRef<HTMLButtonElement>(null);
  const renameRef = useRef<HTMLButtonElement>(null);
  const deleteRef = useRef<HTMLButtonElement>(null);

  // The focus follows the controls that take each other's place.
  useEffect(() => {
    const previous = previousModeRef.current;
    previousModeRef.current = mode;
    if (mode === previous) return;
    if (mode === 'renaming') nameInputRef.current?.select();
    else if (mode === 'confirming') cancelDeleteRef.current?.focus();
    else if (previous === 'renaming') renameRef.current?.focus();
    else deleteRef.current?.focus();
  }, [mode]);

  // An old question must not wait for a click when the settings open again.
  useEffect(() => {
    if (!props.isOpen) setMode((current) => (current === 'confirming' ? 'view' : current));
  }, [props.isOpen]);

  const candidates = groupCandidates(members ?? [], group);
  // Somebody may have joined since the choice.
  const candidateId = candidates.some(({ userId }) => userId === chosenId) ? chosenId : '';

  const openMode = (next: RowMode): void => {
    change.setError(null);
    setNameDraft(group.name);
    setMode(next);
  };

  const handleRename = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (change.isPending) return;
    const name = nameDraft.trim();
    if (name === '') {
      change.setError('Enter a name for the group');
      return;
    }
    void change.run(async () => {
      await openClient().renameGroup(group.id, name);
      await reload();
      setMode('view');
    });
  };

  const handleAdd = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (candidateId === '') return;
    void change.run(async () => {
      await openClient().addGroupMember(group.id, candidateId);
      setChosenId('');
      await reload();
    });
  };

  const removeMember = (userId: string): void => {
    void change.run(async () => {
      await openClient().removeGroupMember(group.id, userId);
      await reload();
    });
  };

  const removeGroup = (): void => {
    void change.run(async () => {
      await openClient().deleteGroup(group.id);
      await props.onDeleted();
    });
  };

  return (
    <li data-testid="group-row" data-group-id={group.id} className="nn-group">
      <div className="nn-group-head">
        <h4 id={nameId} tabIndex={-1} data-testid="group-name">
          {group.name}
        </h4>
        {mode === 'confirming' ? (
          <div className="nn-group-actions">
            <button
              ref={cancelDeleteRef}
              type="button"
              aria-describedby={hintId}
              disabled={change.isPending}
              onClick={() => openMode('view')}
            >
              Cancel
            </button>
            <ConfirmButton
              className="nn-button-destructive"
              label={`Confirm delete ${group.name}`}
              isDisabled={change.isPending}
              onConfirm={removeGroup}
            >
              Confirm delete
            </ConfirmButton>
          </div>
        ) : (
          <div className="nn-group-actions">
            <button
              ref={renameRef}
              type="button"
              className="nn-quiet-button"
              aria-label={`Rename ${group.name}`}
              aria-expanded={mode === 'renaming'}
              disabled={change.isPending}
              onClick={() => openMode(mode === 'renaming' ? 'view' : 'renaming')}
            >
              Rename
            </button>
            <button
              ref={deleteRef}
              type="button"
              className="nn-quiet-button nn-button-quiet-danger"
              aria-label={`Delete ${group.name}`}
              disabled={change.isPending}
              onClick={() => openMode('confirming')}
            >
              Delete
            </button>
          </div>
        )}
      </div>
      {mode === 'confirming' ? (
        <p id={hintId} className="nn-muted nn-admin-hint">
          Everything that is shared with this group loses that grant. This cannot be undone.
        </p>
      ) : null}
      {mode === 'renaming' ? (
        <form
          aria-label={`Rename ${group.name}`}
          className="nn-admin-form"
          onSubmit={handleRename}
          onKeyDown={(event) => {
            // The same key would close the whole dialog.
            if (event.key !== 'Escape') return;
            event.preventDefault();
            openMode('view');
          }}
        >
          <input
            ref={nameInputRef}
            className="nn-input"
            aria-label={`New name for ${group.name}`}
            type="text"
            autoComplete="off"
            value={nameDraft}
            onChange={(event) => setNameDraft(event.currentTarget.value)}
          />
          <button type="submit" disabled={change.isPending}>
            Save group name
          </button>
          <button type="button" disabled={change.isPending} onClick={() => openMode('view')}>
            Cancel
          </button>
        </form>
      ) : null}
      {change.error !== null ? (
        <div role="alert" data-testid="group-row-error">
          {change.error}
        </div>
      ) : null}
      {group.members.length === 0 ? (
        <p className="nn-muted nn-admin-hint">Nobody is in this group yet</p>
      ) : (
        <ul aria-label={`Members of ${group.name}`} className="nn-member-list">
          {group.members.map(({ userId, displayName }) => (
            <li
              key={userId}
              data-testid="group-member"
              data-user-id={userId}
              className="nn-member-row"
            >
              <MemberLabel userId={userId} displayName={displayName} />
              <button
                type="button"
                className="nn-quiet-button"
                aria-label={`Remove ${userId} from ${group.name}`}
                disabled={change.isPending}
                onClick={() => removeMember(userId)}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        aria-label={`Add member to ${group.name}`}
        className="nn-admin-form"
        onSubmit={handleAdd}
      >
        <select
          aria-label={`Member to add to ${group.name}`}
          disabled={candidates.length === 0}
          value={candidateId}
          onChange={(event) => setChosenId(event.currentTarget.value)}
        >
          <option value="">{candidatePrompt(members, candidates.length)}</option>
          {candidates.map(({ userId, displayName }) => (
            <option key={userId} value={userId}>
              {`${displayName} (${userId})`}
            </option>
          ))}
        </select>
        <button type="submit" disabled={change.isPending || candidateId === ''}>
          Add to group
        </button>
      </form>
    </li>
  );
}
