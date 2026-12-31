import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import type { Outcome } from '../shell-context.js';
import type { RestoreOptions, RestoreOutcome } from '../shell-trash.js';
import { pageDisplayTitle } from '../tree-model.js';
import { filterTrash } from '../trash-view.js';
import type { PageDto, TrashedPageDto } from '../types.js';
import { Icon } from './icons.js';
import { Modal } from './modal.js';
import { TrashEntry } from './trash-entry.js';

export interface TrashDialogProps {
  readonly isOpen: boolean;
  /** Another workspace or user starts the dialog afresh. */
  readonly scopeKey: string;
  readonly load: () => Promise<Outcome<readonly TrashedPageDto[]>>;
  readonly restore: (pageId: string, options?: RestoreOptions) => Promise<RestoreOutcome>;
  readonly remove: (pageId: string) => Promise<Outcome<null>>;
  readonly onRestored: (page: PageDto) => void;
  readonly onClose: () => void;
}

type List =
  | { readonly status: 'loading' }
  | { readonly status: 'error'; readonly message: string }
  | { readonly status: 'ready'; readonly entries: readonly TrashedPageDto[] };

const MOVED_MEANWHILE =
  'The page it was in has gone to the trash in the meantime. Read the note, then restore again.';

/** Longer than the pause within a double tap. */
const CONFIRM_AFTER_MS = 500;

/**
 * The confirmation can open under the pointer or finger that asked for it, so the second half of a
 * double click or double tap, or a held `Enter`, must not answer it. Not every browser counts taps in
 * `detail`, therefore clicks and taps also do nothing right after the button appeared.
 */
function ConfirmButton(): ReactElement {
  const [isReady, setIsReady] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setIsReady(true), CONFIRM_AFTER_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <button
      type="submit"
      className="nn-button-destructive"
      aria-disabled={!isReady}
      onClick={(event) => {
        // A click from the keyboard has a `detail` of 0.
        if (event.detail > 1 || (event.detail === 1 && !isReady)) event.preventDefault();
      }}
      onKeyDown={(event) => {
        if (event.repeat) event.preventDefault();
      }}
    >
      Delete permanently
    </button>
  );
}

function ConfirmDelete(props: {
  readonly entry: TrashedPageDto | null;
  readonly onConfirm: (entry: TrashedPageDto) => void;
  readonly onClose: () => void;
}): ReactElement {
  const { entry } = props;
  return (
    <Modal
      isOpen={entry !== null}
      role="alertdialog"
      labelledBy="nn-purge-title"
      className="nn-confirm"
      onClose={props.onClose}
    >
      {entry !== null ? (
        <>
          <h2 id="nn-purge-title">Delete “{pageDisplayTitle(entry.title)}” permanently?</h2>
          <p>
            Everything inside it is deleted too, for everyone in the workspace. This cannot be
            undone.
          </p>
          <form
            className="nn-dialog-actions"
            onSubmit={(event: FormEvent<HTMLFormElement>) => {
              event.preventDefault();
              props.onConfirm(entry);
            }}
          >
            <button type="button" className="nn-button" data-autofocus onClick={props.onClose}>
              Cancel
            </button>
            <ConfirmButton />
          </form>
        </>
      ) : null}
    </Modal>
  );
}

function TrashContent(props: TrashDialogProps): ReactElement {
  const [list, setList] = useState<List>({ status: 'loading' });
  const [query, setQuery] = useState('');
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<TrashedPageDto | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  const requestRef = useRef(0);

  const load = async (): Promise<void> => {
    requestRef.current += 1;
    const request = requestRef.current;
    const outcome = await props.load();
    if (!mountedRef.current || request !== requestRef.current) return;
    setList(
      outcome.ok
        ? { status: 'ready', entries: outcome.value }
        : { status: 'error', message: outcome.message },
    );
  };

  useEffect(() => {
    mountedRef.current = true;
    void load();
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // A deleted entry takes the focus with it.
  useEffect(() => {
    const focused = document.activeElement;
    if (focused === document.body || focused?.tagName === 'DIALOG') searchRef.current?.focus();
  }, [list]);

  const run = async <T,>(
    action: () => Promise<Outcome<T>>,
    onDone: (value: T) => void,
  ): Promise<void> => {
    setIsBusy(true);
    setError(null);
    const outcome = await action();
    if (!mountedRef.current) return;
    setIsBusy(false);
    if (outcome.ok) return onDone(outcome.value);
    setError(outcome.message);
    await load();
  };

  /** The list may be old: a page must not move to the top level before the dialog has said so. */
  const restoreIfAsShown = async (entry: TrashedPageDto): Promise<Outcome<PageDto>> => {
    const outcome = await props.restore(entry.id, { onlyInPlace: !entry.restoresToRoot });
    return !outcome.ok && outcome.movesToRoot === true
      ? { ok: false, message: MOVED_MEANWHILE }
      : outcome;
  };

  const restore = (entry: TrashedPageDto): void => {
    void run(
      () => restoreIfAsShown(entry),
      (page) => {
        props.onClose();
        props.onRestored(page);
      },
    );
  };

  const remove = (entry: TrashedPageDto): void => {
    setConfirming(null);
    void run(
      () => props.remove(entry.id),
      () => void load(),
    );
  };

  const entries = list.status === 'ready' ? filterTrash(list.entries, query) : [];
  const now = Date.now();

  return (
    <>
      <div className="nn-modal-header">
        <h2 id="nn-trash-title">Trash</h2>
        <button
          type="button"
          className="nn-icon-button"
          aria-label="Close trash"
          onClick={props.onClose}
        >
          <Icon name="close" />
        </button>
      </div>
      <input
        ref={searchRef}
        className="nn-input"
        type="search"
        data-autofocus
        aria-label="Search trash"
        placeholder="Search by title…"
        autoComplete="off"
        value={query}
        onChange={(event) => setQuery(event.currentTarget.value)}
      />
      {error !== null ? (
        <div role="alert" data-testid="trash-error">
          {error}
        </div>
      ) : null}
      {list.status === 'loading' ? (
        <p role="status" className="nn-muted nn-trash-note">
          Loading the trash...
        </p>
      ) : null}
      {list.status === 'error' ? (
        <div className="nn-trash-note">
          <div role="alert">The trash could not be loaded. {list.message}</div>
          <button type="button" className="nn-button" onClick={() => void load()}>
            Retry trash
          </button>
        </div>
      ) : null}
      {list.status === 'ready' && entries.length === 0 ? (
        <p role="status" className="nn-muted nn-trash-note" data-testid="trash-empty">
          {list.entries.length === 0 ? 'The trash is empty.' : 'No page in the trash matches.'}
        </p>
      ) : null}
      <ul className="nn-trash-list" aria-label="Pages in the trash">
        {entries.map((entry) => (
          <TrashEntry
            key={entry.id}
            entry={entry}
            now={now}
            isBusy={isBusy}
            onRestore={() => restore(entry)}
            onDelete={() => setConfirming(entry)}
          />
        ))}
      </ul>
      <ConfirmDelete entry={confirming} onConfirm={remove} onClose={() => setConfirming(null)} />
    </>
  );
}

export function TrashDialog(props: TrashDialogProps): ReactElement {
  return (
    <Modal
      isOpen={props.isOpen}
      labelledBy="nn-trash-title"
      className="nn-trash"
      onClose={props.onClose}
    >
      {props.isOpen ? <TrashContent key={props.scopeKey} {...props} /> : null}
    </Modal>
  );
}
