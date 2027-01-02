import { useRef, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { formatRequestError, isAccessDenied } from '../api.js';
import { GRANT_LEVELS, isGrantLevel } from '../grant-client.js';
import type { GrantLevel, PageGroupGrantItem } from '../grant-client.js';
import { useAction } from '../use-action.js';
import { useLoadedList } from '../use-loaded-list.js';
import type { CreateWorkspaceAdminClient } from '../workspace-admin-client.js';
import type { CreateClientFn } from './current-grants-list.js';

const TITLE_ID = 'nn-group-grants-title';

interface PageGroupGrantsProps {
  /** Groups and grants load each time this becomes `true`. */
  readonly isOpen: boolean;
  /** Another workspace, page or user needs another `key`. */
  readonly workspaceId: string;
  readonly pageId: string;
  readonly subject: string;
  readonly createClient: CreateClientFn;
  readonly createAdminClient: CreateWorkspaceAdminClient;
  /** The API refused a change, so the user may not see any grant of the page. */
  readonly onRefused: () => void;
}

type SaveStatus = 'idle' | 'saving' | 'saved' | 'error';

function GroupGrantRow(props: {
  readonly grant: PageGroupGrantItem;
  readonly name: string;
  readonly onRevoke: () => Promise<void>;
}): ReactElement {
  const { grant, name } = props;
  const revoking = useAction(formatRequestError, `#${TITLE_ID}`);
  return (
    <li data-testid="page-group-grant-row" data-group-id={grant.groupId}>
      <span>{name}</span>
      <span data-testid="page-group-grant-level">{grant.level}</span>
      <button
        type="button"
        aria-label={`Revoke group grant for ${name}`}
        disabled={revoking.isPending}
        onClick={() => void revoking.run(props.onRevoke)}
      >
        Revoke
      </button>
      {revoking.error !== null ? (
        <span role="alert" data-testid="page-group-grant-error" data-group-id={grant.groupId}>
          {revoking.error}
        </span>
      ) : null}
    </li>
  );
}

export function PageGroupGrants({
  isOpen,
  workspaceId,
  pageId,
  subject,
  createClient,
  createAdminClient,
  onRefused,
}: PageGroupGrantsProps): ReactElement {
  const [chosenId, setChosenId] = useState('');
  const [level, setLevel] = useState<GrantLevel>('read');
  const [status, setStatus] = useState<SaveStatus>('idle');
  const [message, setMessage] = useState('');
  const [isPending, setIsPending] = useState(false);
  const isSavingRef = useRef(false);
  const draftRef = useRef(0);
  const openClient = () => createClient({ workspaceId, subject });
  const groups = useLoadedList(isOpen, async () =>
    createAdminClient({ workspaceId, subject }).listGroups(),
  );
  const grants = useLoadedList(
    isOpen,
    async () => (await openClient().listPageGrantData(pageId)).groupGrants,
  );

  const choices = groups.items ?? [];
  const groupId = choices.some(({ id }) => id === chosenId) ? chosenId : '';

  const editDraft = (apply: () => void): void => {
    draftRef.current += 1;
    apply();
    setStatus('idle');
    setMessage('');
  };

  const noteRefusal = (error: unknown): void => {
    if (!isAccessDenied(error)) return;
    grants.fail(error);
    onRefused();
  };

  const save = async (): Promise<void> => {
    if (isSavingRef.current || groupId === '') return;
    isSavingRef.current = true;
    const draft = draftRef.current;
    setIsPending(true);
    setStatus('saving');
    setMessage('');
    try {
      await openClient().setPageGroupGrant(pageId, groupId, level);
      // An edit meanwhile is not saved yet.
      if (draftRef.current === draft) setStatus('saved');
      await grants.reload();
    } catch (error) {
      setStatus('error');
      setMessage(formatRequestError(error));
      noteRefusal(error);
    } finally {
      isSavingRef.current = false;
      setIsPending(false);
    }
  };

  const revoke = async (targetId: string): Promise<void> => {
    try {
      await openClient().deletePageGroupGrant(pageId, targetId);
    } catch (error) {
      noteRefusal(error);
      throw error;
    }
    grants.patch((items) => items.filter((item) => item.groupId !== targetId));
    await grants.reload();
  };

  const statusText = { idle: '', saving: 'Saving...', saved: 'Saved', error: message }[status];

  return (
    <section aria-label="Group grants">
      <h2 id={TITLE_ID} tabIndex={-1}>
        Group grants
      </h2>
      <form
        aria-label="Set group grant"
        onSubmit={(event: FormEvent<HTMLFormElement>) => {
          event.preventDefault();
          void save();
        }}
      >
        {groups.items === null ? (
          // Nothing can be chosen before the groups are known.
          <>
            <select aria-label="Group" disabled>
              <option>{groups.status === 'error' ? 'Groups are not loaded' : 'Loading...'}</option>
            </select>
            <select aria-label="Group grant level" disabled>
              <option>{level}</option>
            </select>
          </>
        ) : (
          <>
            <select
              aria-label="Group"
              disabled={choices.length === 0}
              value={groupId}
              onChange={(event) => {
                const next = event.currentTarget.value;
                editDraft(() => setChosenId(next));
              }}
            >
              <option value="">{choices.length === 0 ? 'No groups yet' : 'Choose a group'}</option>
              {choices.map(({ id, name }) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
            <select
              aria-label="Group grant level"
              disabled={choices.length === 0}
              value={level}
              onChange={(event) => {
                const next = event.currentTarget.value;
                if (isGrantLevel(next)) editDraft(() => setLevel(next));
              }}
            >
              {GRANT_LEVELS.map((choice) => (
                <option key={choice} value={choice}>
                  {choice}
                </option>
              ))}
            </select>
          </>
        )}
        <button type="submit" disabled={isPending || groupId === ''}>
          Save group grant
        </button>
      </form>
      {groups.status === 'ready' && choices.length === 0 ? (
        <p className="nn-muted">Create a group in Settings to share this page with it.</p>
      ) : null}
      {groups.error !== null ? (
        <div role="alert" data-testid="group-grant-groups-error">
          Groups could not be loaded. {groups.error}
        </div>
      ) : null}
      <div role="status" data-testid="group-grant-status" data-state={status}>
        {statusText}
      </div>
      <div role="status" data-testid="page-group-grants-status" data-state={grants.status}>
        {grants.status === 'loading' && grants.items === null ? 'Loading group grants...' : ''}
      </div>
      {grants.error !== null ? (
        <div role="alert" data-testid="page-group-grants-error">
          {grants.error}
        </div>
      ) : null}
      <ul aria-label="Page group grants" data-testid="page-group-grants-list">
        {(grants.items ?? []).map((grant) => (
          <GroupGrantRow
            key={grant.groupId}
            grant={grant}
            name={choices.find(({ id }) => id === grant.groupId)?.name ?? grant.groupId}
            onRevoke={() => revoke(grant.groupId)}
          />
        ))}
      </ul>
      {grants.status === 'ready' && grants.items?.length === 0 ? (
        <div data-testid="page-group-grants-empty">No group grants</div>
      ) : null}
    </section>
  );
}
