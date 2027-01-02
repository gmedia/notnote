import { useRef, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { isAccessDenied } from '../api.js';
import { GRANT_LEVELS, createGrantClient, isGrantLevel } from '../grant-client.js';
import type { GrantLevel } from '../grant-client.js';
import { createWorkspaceAdminClient } from '../workspace-admin-client.js';
import type { CreateWorkspaceAdminClient } from '../workspace-admin-client.js';
import { CurrentGrantsList } from './current-grants-list.js';
import type { CreateClientFn } from './current-grants-list.js';
import { PageGroupGrants } from './page-group-grants.js';

interface PageSharingPanelProps {
  readonly workspaceId: string;
  readonly pageId: string;
  readonly subject: string;
  readonly createClient?: CreateClientFn;
  readonly createAdminClient?: CreateWorkspaceAdminClient;
  /** Groups can change in the settings while the panel is closed, so they load when it opens. */
  readonly isOpen?: boolean;
}

type GrantStatus = 'idle' | 'saving' | 'saved' | 'error';
export async function runGrantSave(
  openClient: () => ReturnType<typeof createGrantClient>,
  input: { readonly pageId: string; readonly userId: string; readonly level: string },
  onFailure?: (error: unknown) => void,
): Promise<{ state: 'saved' } | { state: 'error'; message: string }> {
  try {
    await openClient().setPageGrant(input.pageId, input.userId, input.level);
    return { state: 'saved' };
  } catch (error) {
    onFailure?.(error);
    const message =
      error instanceof Error && error.message !== '' ? error.message : 'Request failed';
    return { state: 'error', message };
  }
}

export function PageSharingPanel({
  workspaceId,
  pageId,
  subject,
  createClient = (opts: { workspaceId: string; subject: string }) => createGrantClient(opts),
  createAdminClient = createWorkspaceAdminClient,
  isOpen = true,
}: PageSharingPanelProps): ReactElement {
  const [userId, setUserId] = useState('');
  const [level, setLevel] = useState<GrantLevel>('read');
  const [status, setStatus] = useState<GrantStatus>('idle');
  const [message, setMessage] = useState('');
  const [pending, setPending] = useState(false);
  const [listReloadToken, setListReloadToken] = useState(0);
  const [refusedSaves, setRefusedSaves] = useState(0);
  const [refusedRevokes, setRefusedRevokes] = useState(0);
  const [refusedGroupChanges, setRefusedGroupChanges] = useState(0);
  const inFlightRef = useRef(false);
  const seqRef = useRef(0);
  const scopeKey = `${workspaceId}:${pageId}:${subject}`;

  const editDraft = (apply: () => void): void => {
    seqRef.current += 1;
    apply();
    if (status !== 'idle') {
      setStatus('idle');
      setMessage('');
    }
  };

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setPending(true);
    const seq = ++seqRef.current;
    setStatus('saving');
    setMessage('');
    try {
      const result = await runGrantSave(
        () => createClient({ workspaceId, subject }),
        { pageId, userId, level },
        (error) => {
          if (isAccessDenied(error)) setRefusedSaves((count) => count + 1);
        },
      );
      if (result.state === 'saved') {
        setListReloadToken((token) => token + 1);
      }
      if (result.state === 'error' || seqRef.current === seq) {
        setStatus(result.state);
        setMessage(result.state === 'error' ? result.message : '');
      }
    } finally {
      inFlightRef.current = false;
      setPending(false);
    }
  }

  return (
    <>
      <form aria-label="Set page grant" onSubmit={(event) => void handleSubmit(event)}>
        <input
          aria-label="Grant user ID"
          id="grant-user-id"
          type="text"
          value={userId}
          onChange={(event) => editDraft(() => setUserId(event.currentTarget.value))}
        />
        <select
          aria-label="Grant level"
          id="grant-level"
          value={level}
          onChange={(event) => {
            const next = event.currentTarget.value;
            if (isGrantLevel(next)) editDraft(() => setLevel(next));
          }}
        >
          {GRANT_LEVELS.map((lvl) => (
            <option key={lvl} value={lvl}>
              {lvl}
            </option>
          ))}
        </select>
        <button type="submit" disabled={pending}>
          Save grant
        </button>
      </form>
      <div role="status" data-testid="grant-status" data-state={status}>
        {status === 'saved'
          ? 'Saved'
          : status === 'saving'
            ? 'Saving...'
            : status === 'error'
              ? message
              : ''}
      </div>
      {/* Only managers may see grants. After a refusal the lists start again without their rows. */}
      <CurrentGrantsList
        key={`${scopeKey}:${refusedSaves}:${refusedGroupChanges}`}
        workspaceId={workspaceId}
        pageId={pageId}
        subject={subject}
        scopeKey={scopeKey}
        reloadToken={listReloadToken}
        createClient={createClient}
        onRefused={() => setRefusedRevokes((count) => count + 1)}
      />
      <PageGroupGrants
        key={`groups:${scopeKey}:${refusedSaves}:${refusedRevokes}`}
        isOpen={isOpen}
        workspaceId={workspaceId}
        pageId={pageId}
        subject={subject}
        createClient={createClient}
        createAdminClient={createAdminClient}
        onRefused={() => setRefusedGroupChanges((count) => count + 1)}
      />
    </>
  );
}
