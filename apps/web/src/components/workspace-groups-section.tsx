import { useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { restoreLostFocus } from '../restore-focus.js';
import { useAction } from '../use-action.js';
import { useLoadedList } from '../use-loaded-list.js';
import { adminErrorMessage, createWorkspaceAdminClient } from '../workspace-admin-client.js';
import type { CreateWorkspaceAdminClient, WorkspaceMember } from '../workspace-admin-client.js';
import { GROUPS_TITLE_ID, WorkspaceGroupRow } from './workspace-group-row.js';

export interface WorkspaceGroupsSectionProps {
  /** The list loads each time this becomes `true`. */
  readonly isOpen: boolean;
  /** Another workspace or user needs another `key`. */
  readonly workspaceId: string;
  readonly subject: string;
  /** Who can join a group, `null` before the members are loaded. */
  readonly members: readonly WorkspaceMember[] | null;
  readonly createClient?: CreateWorkspaceAdminClient;
}

export function WorkspaceGroupsSection({
  isOpen,
  workspaceId,
  subject,
  members,
  createClient = createWorkspaceAdminClient,
}: WorkspaceGroupsSectionProps): ReactElement {
  const [name, setName] = useState('');
  const openClient = () => createClient({ workspaceId, subject });
  const list = useLoadedList(isOpen, async () => openClient().listGroups());
  const creating = useAction(adminErrorMessage, '#nn-new-group-name');

  const handleCreate = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (creating.isPending) return;
    const trimmed = name.trim();
    if (trimmed === '') {
      creating.setError('Enter a name for the group');
      return;
    }
    void creating.run(async () => {
      await openClient().createGroup(trimmed);
      setName((current) => (current === name ? '' : current));
      await list.reload();
    });
  };

  const forgetGroup = async (groupId: string): Promise<void> => {
    list.patch((groups) => groups.filter(({ id }) => id !== groupId));
    await list.reload();
    restoreLostFocus(`#${GROUPS_TITLE_ID}`);
  };

  return (
    <section aria-labelledby={GROUPS_TITLE_ID} className="nn-admin">
      <h3 id={GROUPS_TITLE_ID} tabIndex={-1}>
        Groups
      </h3>
      <p className="nn-muted nn-admin-hint">
        Share a page with a group to set the access of all its members at once.
      </p>
      <form aria-label="Create group" className="nn-admin-form" onSubmit={handleCreate}>
        <input
          id="nn-new-group-name"
          className="nn-input"
          aria-label="New group name"
          aria-invalid={creating.error !== null}
          placeholder="Group name"
          type="text"
          autoComplete="off"
          value={name}
          onChange={(event) => setName(event.currentTarget.value)}
        />
        <button type="submit" disabled={creating.isPending}>
          Create group
        </button>
      </form>
      {creating.error !== null ? (
        <div role="alert" data-testid="group-create-error">
          {creating.error}
        </div>
      ) : null}
      <div
        role="status"
        data-testid="groups-status"
        data-state={list.status}
        className={list.items === null ? 'nn-muted nn-admin-notice' : 'nn-visually-hidden'}
      >
        {list.status === 'loading' ? 'Loading groups...' : ''}
      </div>
      {list.error !== null ? (
        <div className="nn-admin-failure">
          <div role="alert" data-testid="groups-error">
            {list.error}
          </div>
          <button type="button" onClick={() => void list.reload()}>
            Retry groups
          </button>
        </div>
      ) : null}
      <ul aria-label="Groups" data-testid="groups-list" className="nn-group-list">
        {(list.items ?? []).map((group) => (
          <WorkspaceGroupRow
            key={group.id}
            isOpen={isOpen}
            group={group}
            members={members}
            openClient={openClient}
            reload={list.reload}
            onDeleted={() => forgetGroup(group.id)}
          />
        ))}
      </ul>
      {list.status === 'ready' && list.items?.length === 0 ? (
        <p data-testid="groups-empty" className="nn-muted nn-admin-hint">
          No groups yet
        </p>
      ) : null}
    </section>
  );
}
