import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import {
  GRANT_LEVELS,
  createGrantClient,
  grantsVisibleForScope,
  isGrantLevel,
} from '../grant-client.js';
import type { GrantLevel, PageGrantItem } from '../grant-client.js';

type CreateClientFn = (opts: {
  workspaceId: string;
  subject: string;
}) => ReturnType<typeof createGrantClient>;

interface PageSharingPanelProps {
  readonly workspaceId: string;
  readonly pageId: string;
  readonly subject: string;
  readonly createClient?: CreateClientFn;
}

type GrantStatus = 'idle' | 'saving' | 'saved' | 'error';
type GrantsListState = 'loading' | 'ready' | 'error';

interface GrantsListData {
  readonly key: string;
  readonly items: readonly PageGrantItem[];
}

interface CurrentGrantsListProps {
  readonly workspaceId: string;
  readonly pageId: string;
  readonly subject: string;
  readonly scopeKey: string;
  readonly reloadToken: number;
  readonly createClient: CreateClientFn;
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error && error.message !== '' ? error.message : 'Request failed';
}

function CurrentGrantsList({
  workspaceId,
  pageId,
  subject,
  scopeKey,
  reloadToken,
  createClient,
}: CurrentGrantsListProps): ReactElement {
  const [listState, setListState] = useState<GrantsListState>('loading');
  const [listData, setListData] = useState<GrantsListData | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [revokingUserIds, setRevokingUserIds] = useState<readonly string[]>([]);
  const mountedRef = useRef(true);
  const revokingRef = useRef<Set<string>>(new Set());
  const listFetchSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const fetchSeq = ++listFetchSeqRef.current;
    setListState('loading');
    setErrorMessage(null);
    const load = async (): Promise<void> => {
      try {
        const items = await createClient({ workspaceId, subject }).listPageGrants(pageId);
        if (cancelled || fetchSeq !== listFetchSeqRef.current) return;
        setListData({ key: scopeKey, items });
        setListState('ready');
        setErrorMessage(null);
      } catch (error) {
        if (cancelled || fetchSeq !== listFetchSeqRef.current) return;
        setListData(null);
        setListState('error');
        setErrorMessage(formatErrorMessage(error));
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [scopeKey, reloadToken]);

  async function handleRevoke(targetUserId: string): Promise<void> {
    if (revokingRef.current.has(targetUserId)) return;
    revokingRef.current.add(targetUserId);
    setRevokingUserIds(Array.from(revokingRef.current));
    try {
      const client = createClient({ workspaceId, subject });
      await client.deletePageGrant(pageId, targetUserId);
      const fetchSeq = ++listFetchSeqRef.current;
      const items = await client.listPageGrants(pageId);
      if (!mountedRef.current || fetchSeq !== listFetchSeqRef.current) return;
      setListData({ key: scopeKey, items });
      setListState('ready');
      setErrorMessage(null);
    } catch (error) {
      if (!mountedRef.current) return;
      setListState('error');
      setErrorMessage(formatErrorMessage(error));
    } finally {
      revokingRef.current.delete(targetUserId);
      if (mountedRef.current) setRevokingUserIds(Array.from(revokingRef.current));
    }
  }

  const visibleItems = grantsVisibleForScope(listData, scopeKey);

  return (
    <section aria-label="Current grants">
      <h2>Current grants</h2>
      <div data-testid="page-grants-status" role="status" data-state={listState}>
        {listState === 'loading' ? 'Loading grants...' : ''}
      </div>
      {errorMessage !== null ? (
        <div role="alert" data-testid="grant-list-error">
          {errorMessage}
        </div>
      ) : null}
      <ul aria-label="Page grants" data-testid="page-grants-list">
        {visibleItems.map((g) => (
          <li key={g.userId} data-testid="page-grant-row" data-user-id={g.userId}>
            <span>{g.userId}</span>
            <span data-testid="page-grant-level">{g.level}</span>
            <button
              type="button"
              aria-label={'Revoke grant for ' + g.userId}
              data-testid="revoke-grant-button"
              data-user-id={g.userId}
              disabled={revokingUserIds.includes(g.userId)}
              onClick={() => void handleRevoke(g.userId)}
            >
              Revoke
            </button>
          </li>
        ))}
      </ul>
      {listState === 'ready' && visibleItems.length === 0 ? (
        <div data-testid="page-grants-empty">No explicit grants</div>
      ) : null}
    </section>
  );
}

export async function runGrantSave(
  openClient: () => ReturnType<typeof createGrantClient>,
  input: { readonly pageId: string; readonly userId: string; readonly level: string },
): Promise<{ state: 'saved' } | { state: 'error'; message: string }> {
  try {
    await openClient().setPageGrant(input.pageId, input.userId, input.level);
    return { state: 'saved' };
  } catch (error) {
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
}: PageSharingPanelProps): ReactElement {
  const [userId, setUserId] = useState('');
  const [level, setLevel] = useState<GrantLevel>('read');
  const [status, setStatus] = useState<GrantStatus>('idle');
  const [message, setMessage] = useState('');
  const [pending, setPending] = useState(false);
  const [listReloadToken, setListReloadToken] = useState(0);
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
      const result = await runGrantSave(() => createClient({ workspaceId, subject }), {
        pageId,
        userId,
        level,
      });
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
      <CurrentGrantsList
        key={scopeKey}
        workspaceId={workspaceId}
        pageId={pageId}
        subject={subject}
        scopeKey={scopeKey}
        reloadToken={listReloadToken}
        createClient={createClient}
      />
    </>
  );
}
