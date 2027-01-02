import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { isAccessDenied } from '../api.js';
import { createGrantClient, grantsVisibleForScope } from '../grant-client.js';
import type { PageGrantItem } from '../grant-client.js';

export type CreateClientFn = (opts: {
  workspaceId: string;
  subject: string;
}) => ReturnType<typeof createGrantClient>;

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
  /** The API refused a revoke, so the user may not see any grant of the page. */
  readonly onRefused: () => void;
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error && error.message !== '' ? error.message : 'Request failed';
}

export function CurrentGrantsList({
  workspaceId,
  pageId,
  subject,
  scopeKey,
  reloadToken,
  createClient,
  onRefused,
}: CurrentGrantsListProps): ReactElement {
  const [listState, setListState] = useState<GrantsListState>('loading');
  const [listData, setListData] = useState<GrantsListData | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  /** By user ID, so that the result of one revoke does not hide the failure of another. */
  const [revokeErrors, setRevokeErrors] = useState<ReadonlyMap<string, string>>(new Map());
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
        showItems(items);
      } catch (error) {
        if (cancelled || fetchSeq !== listFetchSeqRef.current) return;
        showError(error);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [scopeKey, reloadToken]);

  function showItems(items: readonly PageGrantItem[]): void {
    setListData({ key: scopeKey, items });
    setListState('ready');
    setErrorMessage(null);
    // A user without a grant has nothing left to revoke, also if they get a new grant later.
    const listed = new Set(items.map(({ userId }) => userId));
    setRevokeErrors((errors) => new Map([...errors].filter(([userId]) => listed.has(userId))));
  }

  function setRevokeError(userId: string, message: string | null): void {
    setRevokeErrors((errors) => {
      const next = new Map(errors);
      if (message === null) next.delete(userId);
      else next.set(userId, message);
      return next;
    });
  }

  function showError(error: unknown): void {
    if (isAccessDenied(error)) {
      // Only managers may see grants. An answer from before the denial must not show them again.
      listFetchSeqRef.current += 1;
      setListData(null);
    }
    setListState('error');
    setErrorMessage(formatErrorMessage(error));
  }

  async function handleRevoke(targetUserId: string): Promise<void> {
    if (revokingRef.current.has(targetUserId)) return;
    revokingRef.current.add(targetUserId);
    setRevokingUserIds(Array.from(revokingRef.current));
    setRevokeError(targetUserId, null);
    try {
      const client = createClient({ workspaceId, subject });
      try {
        await client.deletePageGrant(pageId, targetUserId);
      } catch (error) {
        if (!mountedRef.current) return;
        setRevokeError(targetUserId, formatErrorMessage(error));
        // The refusal removes all rows, and with them the place of the message above.
        if (isAccessDenied(error)) {
          showError(error);
          onRefused();
        }
        return;
      }
      const fetchSeq = ++listFetchSeqRef.current;
      if (mountedRef.current) {
        // The grant is gone, even if loading the list again fails.
        setListData((data) =>
          data === null
            ? null
            : { ...data, items: data.items.filter((item) => item.userId !== targetUserId) },
        );
      }
      const items = await client.listPageGrants(pageId);
      if (!mountedRef.current || fetchSeq !== listFetchSeqRef.current) return;
      showItems(items);
    } catch (error) {
      if (!mountedRef.current) return;
      showError(error);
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
            {revokeErrors.has(g.userId) ? (
              <span role="alert" data-testid="grant-list-error" data-user-id={g.userId}>
                {revokeErrors.get(g.userId)}
              </span>
            ) : null}
          </li>
        ))}
      </ul>
      {listState === 'ready' && visibleItems.length === 0 ? (
        <div data-testid="page-grants-empty">No explicit grants</div>
      ) : null}
    </section>
  );
}
