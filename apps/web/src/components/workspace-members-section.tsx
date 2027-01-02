import { useEffect, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { useAction } from '../use-action.js';
import { useLoadedList } from '../use-loaded-list.js';
import { adminErrorMessage, createWorkspaceAdminClient } from '../workspace-admin-client.js';
import type { CreateWorkspaceAdminClient, WorkspaceMember } from '../workspace-admin-client.js';

export interface WorkspaceMembersSectionProps {
  /** The list loads each time this becomes `true`. */
  readonly isOpen: boolean;
  /** Another workspace or user needs another `key`. */
  readonly workspaceId: string;
  readonly subject: string;
  readonly createClient?: CreateWorkspaceAdminClient;
  /** Gets each loaded list, and `null` while there is none. */
  readonly onMembersChange?: (members: readonly WorkspaceMember[] | null) => void;
}

/** The name, and the ID below it. A user without a name of their own has the ID as the name. */
export function MemberLabel(props: {
  readonly userId: string;
  readonly displayName: string;
}): ReactElement {
  const name = props.displayName === '' ? props.userId : props.displayName;
  return (
    <span className="nn-member-label">
      <span className="nn-member-name">{name}</span>
      {name === props.userId ? null : <span className="nn-member-id">{props.userId}</span>}
    </span>
  );
}

export function WorkspaceMembersSection({
  isOpen,
  workspaceId,
  subject,
  createClient = createWorkspaceAdminClient,
  onMembersChange,
}: WorkspaceMembersSectionProps): ReactElement {
  const [userId, setUserId] = useState('');
  const [notice, setNotice] = useState('');
  const openClient = () => createClient({ workspaceId, subject });
  const list = useLoadedList(isOpen, async () => openClient().listMembers());
  const adding = useAction(adminErrorMessage, '#nn-new-member-id');

  useEffect(() => onMembersChange?.(list.items), [list.items]);

  const handleAdd = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (adding.isPending) return;
    setNotice('');
    const target = userId.trim();
    if (target === '') {
      adding.setError('Enter the ID of the user to add');
      return;
    }
    void adding.run(async () => {
      const { member, added } = await openClient().addMember(target);
      setUserId((current) => (current === userId ? '' : current));
      const name = member.displayName === '' ? member.userId : member.displayName;
      setNotice(added ? `${name} was added` : `${name} is already a member`);
      await list.reload();
    });
  };

  return (
    <section aria-labelledby="nn-members-title" className="nn-admin">
      <h3 id="nn-members-title">Workspace members</h3>
      <p className="nn-muted nn-admin-hint">
        A new member can manage every page until a page grant limits them.
      </p>
      <form aria-label="Add workspace member" className="nn-admin-form" onSubmit={handleAdd}>
        <input
          id="nn-new-member-id"
          className="nn-input"
          aria-label="Member user ID"
          aria-invalid={adding.error !== null}
          placeholder="User ID"
          type="text"
          autoComplete="off"
          spellCheck={false}
          value={userId}
          onChange={(event) => setUserId(event.currentTarget.value)}
        />
        <button type="submit" disabled={adding.isPending}>
          Add member
        </button>
      </form>
      {adding.error !== null ? (
        <div role="alert" data-testid="member-add-error">
          {adding.error}
        </div>
      ) : null}
      <div role="status" data-testid="member-add-notice" className="nn-muted nn-admin-notice">
        {notice}
      </div>
      <div
        role="status"
        data-testid="workspace-members-status"
        data-state={list.status}
        className={list.items === null ? 'nn-muted nn-admin-notice' : 'nn-visually-hidden'}
      >
        {list.status === 'loading' ? 'Loading members...' : ''}
      </div>
      {list.error !== null ? (
        <div className="nn-admin-failure">
          <div role="alert" data-testid="members-error">
            {list.error}
          </div>
          <button type="button" onClick={() => void list.reload()}>
            Retry members
          </button>
        </div>
      ) : null}
      <ul
        aria-label="Workspace members"
        data-testid="workspace-members-list"
        className="nn-member-list"
      >
        {(list.items ?? []).map((member) => (
          <li
            key={member.userId}
            data-testid="workspace-member-row"
            data-user-id={member.userId}
            className="nn-member-row"
          >
            <MemberLabel userId={member.userId} displayName={member.displayName} />
          </li>
        ))}
      </ul>
    </section>
  );
}
