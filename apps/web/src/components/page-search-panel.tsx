import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent, ReactElement } from 'react';
import { createHttpApiClient } from '../api.js';
import { nextListIndex } from '../list-keys.js';
import { createHttpSearchClient } from '../search-client.js';
import { searchWithRows } from '../search-rows.js';
import { pageDisplayTitle } from '../tree-model.js';
import type { SearchPageDto } from '../types.js';
import { Icon } from './icons.js';
import { PageGlyph } from './page-glyph.js';

export interface PageSearchPanelProps {
  readonly workspaceId: string;
  readonly subject: string;
  readonly onSelectPage: (pageId: string) => void;
}

type SearchStatus = 'idle' | 'loading' | 'done' | 'error';

/** Searches while the user types, after a pause, so that not every letter sends a request. */
const TYPING_PAUSE_MS = 250;

export function PageSearchPanel({
  workspaceId,
  subject,
  onSelectPage,
}: PageSearchPanelProps): ReactElement {
  const client = useMemo(() => createHttpSearchClient({ subject }), [subject]);
  const pageList = useMemo(() => createHttpApiClient({ subject }), [subject]);
  const [draft, setDraft] = useState('');
  const [status, setStatus] = useState<SearchStatus>('idle');
  const [results, setResults] = useState<readonly SearchPageDto[]>([]);
  const [errorMessage, setErrorMessage] = useState('');
  const reqIdRef = useRef(0);
  const mountedRef = useRef(true);
  const inputRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLUListElement>(null);
  const typingTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [viewOwner, setViewOwner] = useState({ workspaceId, client });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqIdRef.current += 1;
      clearTimeout(typingTimerRef.current);
    };
  }, []);

  if (viewOwner.workspaceId !== workspaceId || viewOwner.client !== client) {
    reqIdRef.current += 1;
    clearTimeout(typingTimerRef.current);
    setViewOwner({ workspaceId, client });
    setDraft('');
    setResults([]);
    setStatus('idle');
    setErrorMessage('');
  }

  async function runSearch(query: string): Promise<void> {
    clearTimeout(typingTimerRef.current);
    if (query.trim() === '') {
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
      const pages = await searchWithRows(
        () => client.searchPages(workspaceId, query),
        () => pageList.listPages(workspaceId),
        query,
      );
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

  const changeDraft = (query: string): void => {
    setDraft(query);
    clearTimeout(typingTimerRef.current);
    // An answer for the text before this change must not show under the new one.
    reqIdRef.current += 1;
    setResults([]);
    setStatus('idle');
    setErrorMessage('');
    if (query.trim() === '') return;
    typingTimerRef.current = setTimeout(() => void runSearch(query), TYPING_PAUSE_MS);
  };

  const resultButtons = (): HTMLButtonElement[] =>
    Array.from(resultsRef.current?.querySelectorAll('button') ?? []);

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== 'ArrowDown') return;
    event.preventDefault();
    resultButtons()[0]?.focus();
  };

  const handleResultKeyDown = (event: KeyboardEvent<HTMLUListElement>): void => {
    const buttons = resultButtons();
    const index = buttons.indexOf(event.target as HTMLButtonElement);
    if (event.key === 'ArrowUp' && index === 0) {
      event.preventDefault();
      inputRef.current?.focus();
      return;
    }
    const next = nextListIndex(event.key, index, buttons.length);
    if (next === null) return;
    event.preventDefault();
    buttons[next]?.focus();
  };

  return (
    <section aria-label="Page search">
      <form
        aria-label="Page search form"
        onSubmit={(event: FormEvent<HTMLFormElement>) => {
          event.preventDefault();
          void runSearch(draft);
        }}
      >
        <Icon name="search" />
        <input
          ref={inputRef}
          data-autofocus
          aria-label="Search pages"
          data-testid="page-search-input"
          type="search"
          placeholder="Search pages…"
          autoComplete="off"
          value={draft}
          onChange={(event) => changeDraft(event.currentTarget.value)}
          onKeyDown={handleInputKeyDown}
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
      <ul ref={resultsRef} data-testid="page-search-results" onKeyDown={handleResultKeyDown}>
        {results.map((page) => (
          <li key={page.id}>
            <button type="button" data-page-id={page.id} onClick={() => onSelectPage(page.id)}>
              <PageGlyph icon={page.icon} />
              <span className="nn-search-result">
                <span className="nn-option-title">{pageDisplayTitle(page.title)}</span>
                {page.snippet !== undefined ? (
                  <span className="nn-search-snippet" data-testid="page-search-snippet">
                    {page.snippet}
                  </span>
                ) : null}
              </span>
            </button>
          </li>
        ))}
        {status === 'done' && results.length === 0 ? <li>No matching pages</li> : null}
      </ul>
    </section>
  );
}
