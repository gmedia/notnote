import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { createHttpSearchClient } from '../search-client.js';
import type { PageDto } from '../types.js';

export interface PageSearchPanelProps {
  readonly workspaceId: string;
  readonly subject: string;
  readonly onSelectPage: (pageId: string) => void;
}

type SearchStatus = 'idle' | 'loading' | 'done' | 'error';

export function PageSearchPanel({
  workspaceId,
  subject,
  onSelectPage,
}: PageSearchPanelProps): ReactElement {
  const client = useMemo(() => createHttpSearchClient({ subject }), [subject]);
  const [draft, setDraft] = useState('');
  const [status, setStatus] = useState<SearchStatus>('idle');
  const [results, setResults] = useState<readonly PageDto[]>([]);
  const [errorMessage, setErrorMessage] = useState('');
  const reqIdRef = useRef(0);
  const mountedRef = useRef(true);
  const [viewOwner, setViewOwner] = useState({ workspaceId, client });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqIdRef.current += 1;
    };
  }, []);

  if (viewOwner.workspaceId !== workspaceId || viewOwner.client !== client) {
    reqIdRef.current += 1;
    setViewOwner({ workspaceId, client });
    setDraft('');
    setResults([]);
    setStatus('idle');
    setErrorMessage('');
  }

  async function runSearch(): Promise<void> {
    if (draft.trim() === '') {
      reqIdRef.current += 1;
      setStatus('idle');
      setResults([]);
      setErrorMessage('');
      return;
    }
    const myId = ++reqIdRef.current;
    setStatus('loading');
    setResults([]);
    setErrorMessage('');
    try {
      const pages = await client.searchPages(workspaceId, draft);
      if (!mountedRef.current || myId !== reqIdRef.current) return;
      setResults(pages);
      setStatus('done');
    } catch (error) {
      if (!mountedRef.current || myId !== reqIdRef.current) return;
      setResults([]);
      setErrorMessage(
        error instanceof Error && error.message !== '' ? error.message : 'Request failed',
      );
      setStatus('error');
    }
  }

  return (
    <section aria-label="Page search">
      <form
        aria-label="Page search form"
        onSubmit={(event: FormEvent<HTMLFormElement>) => {
          event.preventDefault();
          void runSearch();
        }}
      >
        <input
          aria-label="Search pages"
          data-testid="page-search-input"
          type="search"
          value={draft}
          onChange={(event) => setDraft(event.currentTarget.value)}
        />
        <button type="submit">Search</button>
      </form>
      <div data-testid="page-search-status" role="status" data-state={status}>
        {status === 'loading'
          ? 'Searching...'
          : status === 'done'
            ? 'Search complete'
            : status === 'error'
              ? 'Search failed'
              : ''}
      </div>
      {status === 'error' ? <div role="alert">{errorMessage}</div> : null}
      <ul data-testid="page-search-results">
        {results.map((page) => (
          <li key={page.id}>
            <button type="button" data-page-id={page.id} onClick={() => onSelectPage(page.id)}>
              {page.title}
            </button>
          </li>
        ))}
        {status === 'done' && results.length === 0 ? <li>No matching pages</li> : null}
      </ul>
    </section>
  );
}
