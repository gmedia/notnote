import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactElement } from 'react';
import { formatRequestError } from '../api.js';
import type { CellDraft } from '../cell-value.js';
import type { DatabaseRowDto } from '../database-client.js';
import {
  relationConfigOf,
  relationLimitMax,
  relationLinkTitle,
  relationToggleLink,
  relationValueOf,
} from '../relation-model.js';
import type { RelationEditorClient, RelationLink } from '../relation-model.js';
import type { CellEditorProps } from './cell-editor.js';
import { editorKeyAction, isCellLeft } from './cell-editor-events.js';
import { nextItem } from './editor/popup-menu.js';

const GAP = 4;
const MARGIN = 8;

type TargetState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly titleProp: string }
  | { readonly status: 'error'; readonly message: string };

type ResultsState =
  | { readonly status: 'idle' }
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly rows: readonly DatabaseRowDto[] }
  | { readonly status: 'error'; readonly message: string };

function placeList(input: HTMLElement, list: HTMLElement): void {
  const anchor = input.getBoundingClientRect();
  const { width, height } = list.getBoundingClientRect();
  const maxLeft = document.documentElement.clientWidth - width - MARGIN;
  const below = anchor.bottom + GAP;
  const isBelow = below + height <= window.innerHeight || anchor.top < height + GAP;
  list.style.left = `${Math.max(MARGIN, Math.min(anchor.left, maxLeft))}px`;
  list.style.top = `${isBelow ? below : anchor.top - GAP - height}px`;
}

function rowTitle(row: DatabaseRowDto, titleProp: string | null): string {
  const raw = titleProp === null ? undefined : row.values[titleProp];
  const title = typeof raw === 'string' ? raw.trim() : '';
  return title === '' ? row.id : title;
}

export interface RelationEditorProps extends CellEditorProps {
  readonly client?: RelationEditorClient | undefined;
  readonly storedValue?: unknown;
}

/** Searches the linked rows by title and edits the links of one relation cell. */
export function RelationEditor(props: RelationEditorProps): ReactElement {
  const { column, cell, client, storedValue, onDraft, onFinish, onCancel } = props;
  const { name, config } = column;
  const relationConfig = relationConfigOf(config);
  const targetId = relationConfig?.dataSourceId;
  const limit = relationConfig?.limit ?? 'many';
  const hiddenCount = relationValueOf(storedValue).hiddenCount;
  const maxLinks = relationLimitMax(limit);
  const links = cell.draft.links ?? [];
  const totalLinks = links.length + hiddenCount;
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const loadSeqRef = useRef(0);
  const searchSeqRef = useRef(0);
  const [target, setTarget] = useState<TargetState>({ status: 'loading' });
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<ResultsState>({ status: 'idle' });
  const [highlight, setHighlight] = useState(-1);
  const [localError, setLocalError] = useState<string | null>(null);
  const { error, focusRequest } = cell;
  const shownError = error ?? localError;
  const titleProp = target.status === 'ready' ? target.titleProp : null;

  useEffect(() => {
    loadSeqRef.current += 1;
    const seq = loadSeqRef.current;
    if (client === undefined || targetId === undefined) {
      setTarget({ status: 'error', message: 'The linked database is not available' });
      return;
    }
    setTarget({ status: 'loading' });
    let active = true;
    client.listDatabases().then(
      (databases) => {
        if (!active || seq !== loadSeqRef.current) return;
        const database = databases.find((item) => item.dataSourceId === targetId);
        if (database === undefined) {
          setTarget({ status: 'error', message: 'The linked database is not available' });
          return;
        }
        const title = database.properties.find((property) => property.type === 'title');
        if (title === undefined) {
          setTarget({ status: 'error', message: 'The linked database has no title column' });
          return;
        }
        setTarget({ status: 'ready', titleProp: title.name });
      },
      (loadError: unknown) => {
        if (!active || seq !== loadSeqRef.current) return;
        setTarget({ status: 'error', message: formatRequestError(loadError) });
      },
    );
    return () => {
      active = false;
    };
  }, [client, targetId]);

  useEffect(() => {
    if (client === undefined || targetId === undefined || titleProp === null) {
      setResults({ status: 'idle' });
      return;
    }
    searchSeqRef.current += 1;
    const seq = searchSeqRef.current;
    let active = true;
    const text = query.trim();
    const params = text === '' ? undefined : { filterProp: titleProp, op: 'contains', value: text };
    setResults({ status: 'loading' });
    const timer = setTimeout(
      () => {
        client.listRowsPage(targetId, params, { limit: 20, offset: 0 }).then(
          (page) => {
            if (!active || seq !== searchSeqRef.current) return;
            setResults({ status: 'ready', rows: page.rows });
            setHighlight(page.rows.length > 0 && text !== '' ? 0 : -1);
          },
          (searchError: unknown) => {
            if (!active || seq !== searchSeqRef.current) return;
            setResults({ status: 'error', message: formatRequestError(searchError) });
          },
        );
      },
      text === '' ? 0 : 150,
    );
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [client, targetId, titleProp, query]);

  useLayoutEffect(() => {
    inputRef.current?.focus();
  }, [focusRequest]);

  useLayoutEffect(() => {
    const place = (): void => {
      if (inputRef.current !== null && listRef.current !== null) {
        placeList(inputRef.current, listRef.current);
      }
    };
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  });

  useLayoutEffect(() => {
    listRef.current
      ?.querySelector('[data-highlighted="true"]')
      ?.scrollIntoView({ block: 'nearest' });
  }, [highlight]);

  const draftWith = (nextLinks: readonly RelationLink[]): CellDraft => ({
    text: '',
    labels: [],
    links: nextLinks,
  });
  const pick = (row: DatabaseRowDto): void => {
    const picked: RelationLink = { rowId: row.id, title: rowTitle(row, titleProp) };
    const result = relationToggleLink({ links, picked, limit, hiddenCount });
    if (!result.ok) {
      setLocalError(result.message);
      return;
    }
    setLocalError(null);
    const draft = draftWith(result.links);
    onDraft(draft);
    if (limit === 'one') onFinish(draft, 'stay');
  };
  const remove = (link: RelationLink): void => {
    const result = relationToggleLink({ links, picked: link, limit, hiddenCount });
    if (!result.ok) {
      setLocalError(result.message);
      return;
    }
    setLocalError(null);
    onDraft(draftWith(result.links));
  };
  const highlighted = results.status === 'ready' ? results.rows[highlight] : undefined;
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    event.stopPropagation();
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (results.status === 'ready') {
        setHighlight(nextItem(highlight, results.rows.length, event.key) ?? -1);
      }
      return;
    }
    if (event.key === 'Backspace' && query === '' && links.length > 0) {
      event.preventDefault();
      const last = links[links.length - 1];
      if (last !== undefined) remove(last);
      return;
    }
    const action = editorKeyAction(event);
    if (action === null) return;
    event.preventDefault();
    if (action === 'cancel') {
      onCancel();
      return;
    }
    if (action === 'stay' && highlighted !== undefined) {
      pick(highlighted);
      return;
    }
    onFinish(cell.draft, action);
  };

  return (
    <>
      {links.length > 0 || hiddenCount > 0 ? (
        <div className="nn-cell-labels" data-testid="relation-chosen">
          {links.map((link) => {
            const title = relationLinkTitle(link);
            return (
              <span key={link.rowId} className="nn-relation-chip">
                {title}
                <button
                  type="button"
                  className="nn-relation-remove"
                  aria-label={`Remove link to ${title}`}
                  title={`Remove link to ${title}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => remove(link)}
                >
                  ×
                </button>
              </span>
            );
          })}
          {hiddenCount > 0 ? (
            <span
              className="nn-relation-hidden"
              data-testid="relation-editor-hidden"
              title={`${hiddenCount} linked ${hiddenCount === 1 ? 'row' : 'rows'} you cannot see`}
            >
              {`+${hiddenCount} hidden`}
            </span>
          ) : null}
        </div>
      ) : null}
      <input
        ref={inputRef}
        className="nn-cell-input"
        type="text"
        role="combobox"
        aria-label={`Edit ${name}`}
        aria-expanded="true"
        aria-autocomplete="list"
        aria-controls={listId}
        aria-invalid={shownError !== null}
        {...(shownError === null ? {} : { 'aria-describedby': `${listId}-error` })}
        {...(highlighted === undefined
          ? {}
          : { 'aria-activedescendant': `${listId}-${highlight}` })}
        placeholder="Search rows by title"
        value={query}
        onChange={(event) => {
          setQuery(event.currentTarget.value);
          setHighlight(-1);
          setLocalError(null);
        }}
        onKeyDown={onKeyDown}
        onBlur={(event) => {
          if (isCellLeft(event)) onFinish(cell.draft, 'leave');
        }}
      />
      <p className="nn-relation-hint" data-testid="relation-limit">
        {`${totalLinks} of ${maxLinks} links`}
      </p>
      {shownError === null ? null : (
        <p id={`${listId}-error`} role="alert" className="nn-cell-error" data-testid="cell-error">
          {shownError}
        </p>
      )}
      <div
        ref={listRef}
        className="nn-menu nn-cell-menu"
        onMouseDown={(event) => event.preventDefault()}
      >
        {target.status === 'error' ? (
          <p role="alert" data-testid="relation-target-error">
            {target.message}
          </p>
        ) : null}
        <div
          id={listId}
          role="listbox"
          aria-label={`Rows of ${name}`}
          aria-multiselectable={limit !== 'one'}
        >
          {results.status === 'loading' ? <p>Searching...</p> : null}
          {results.status === 'error' ? (
            <p role="alert" data-testid="relation-search-error">
              {results.message}
            </p>
          ) : null}
          {results.status === 'ready'
            ? results.rows.map((row, index) => {
                const title = rowTitle(row, titleProp);
                const isChosen = links.some((link) => link.rowId === row.id);
                return (
                  <div
                    key={row.id}
                    id={`${listId}-${index}`}
                    role="option"
                    className="nn-option"
                    aria-selected={isChosen}
                    data-highlighted={index === highlight}
                    onClick={() => pick(row)}
                  >
                    {title}
                  </div>
                );
              })
            : null}
          {results.status === 'ready' && results.rows.length === 0 ? <p>No rows found</p> : null}
        </div>
      </div>
    </>
  );
}
