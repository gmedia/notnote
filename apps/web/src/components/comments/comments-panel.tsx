import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactElement } from 'react';
import { commentDrafts } from '../../comments/drafts.js';
import type { DraftScope, ThreadFilter } from '../../comments/drafts.js';
import type { PageComments } from '../../comments/page-comments.js';
import { Icon } from '../icons.js';
import { CommentComposer, useDraft } from './comment-composer.js';
import type { ComposerContext } from './comment-composer.js';
import { StrandedComments } from './stranded-comments.js';
import { ThreadCard } from './thread-card.js';

/** What the panel should put the focus on. A new number asks again. */
export interface PanelFocus {
  readonly seq: number;
  readonly target: 'panel' | 'new' | { readonly threadId: string };
}

export interface CommentsPanelProps {
  readonly comments: PageComments;
  readonly scope: DraftScope;
  readonly userId: string;
  readonly activeThreadId: string | null;
  /** The threads whose quoted text is not in the page; empty while that is unknown. */
  readonly goneThreadIds: ReadonlySet<string>;
  readonly focus: PanelFocus;
  readonly onActivate: (threadId: string) => void;
  readonly onShowInPage: (threadId: string) => void;
  readonly onClose: () => void;
}

export function CommentsPanel(props: CommentsPanelProps): ReactElement {
  const { comments, scope } = props;
  const state = useSyncExternalStore(comments.subscribe, comments.getState, comments.getState);
  const [filter, setFilter] = useState<ThreadFilter>('open');
  const panelRef = useRef<HTMLElement>(null);
  const servedRef = useRef(0);
  const askedRef = useRef(0);
  const [missingSeq, setMissingSeq] = useState(0);
  const draft = useDraft(scope, { kind: 'new' });
  const threads = state.threads ?? [];
  const open = threads.filter((thread) => thread.resolvedAt === null);
  const resolved = threads.filter((thread) => thread.resolvedAt !== null);
  const shown = filter === 'open' ? open : resolved;
  const canWrite = state.access === 'write';

  const context: ComposerContext = {
    scope,
    members: state.members,
    loadMembers: () => void comments.loadMembers(),
    send: (sent) => comments.send(sent),
  };

  useEffect(() => {
    const { seq, target } = props.focus;
    if (servedRef.current === seq) return;
    const panel = panelRef.current;
    if (panel === null) return;
    if (target === 'panel' || target === 'new') {
      const field =
        target === 'new' || canWrite
          ? panel.querySelector<HTMLElement>('[data-composer="new"] textarea')
          : null;
      // The field appears once the API has said that the user may write.
      if (field === null && state.access === 'unknown' && state.error === null) return;
      servedRef.current = seq;
      (field ?? panel.querySelector<HTMLElement>('[data-comments-heading]'))?.focus();
      return;
    }
    const thread = threads.find((item) => item.id === target.threadId);
    if (thread === undefined) {
      if (state.threads === null || askedRef.current === seq) return;
      askedRef.current = seq;
      // The thread can be newer than the last answer, so it is only missing after another one.
      void comments.refresh().then(() => {
        const { threads: known, error } = comments.getState();
        if (known === null || servedRef.current === seq) return;
        if (known.some(({ id }) => id === target.threadId)) return;
        if (error !== null) {
          askedRef.current = 0;
          return;
        }
        servedRef.current = seq;
        setMissingSeq(seq);
        panelRef.current?.querySelector<HTMLElement>('[data-comments-heading]')?.focus();
      });
      return;
    }
    const wanted = thread.resolvedAt === null ? 'open' : 'resolved';
    if (wanted !== filter) {
      setFilter(wanted);
      return;
    }
    servedRef.current = seq;
    const card = panel.querySelector<HTMLElement>(`[data-thread="${thread.id}"]`);
    card?.scrollIntoView({ block: 'nearest' });
    card?.focus();
  });

  const filterButton = (value: ThreadFilter, label: string, count: number) => (
    <button
      type="button"
      className="nn-filter-button"
      aria-pressed={filter === value}
      onClick={() => setFilter(value)}
    >
      {label} <span className="nn-muted">{count}</span>
    </button>
  );

  return (
    <aside
      ref={panelRef}
      id="nn-comments"
      className="nn-comments"
      aria-label="Comments"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented) return;
        event.preventDefault();
        props.onClose();
      }}
    >
      <header className="nn-comments-head">
        <h2 tabIndex={-1} data-comments-heading="">
          Comments
        </h2>
        <div className="nn-comments-filter" role="group" aria-label="Show threads">
          {filterButton('open', 'Open', open.length)}
          {filterButton('resolved', 'Resolved', resolved.length)}
        </div>
        <button
          type="button"
          className="nn-icon-button"
          aria-label="Close comments"
          onClick={props.onClose}
        >
          <Icon name="close" />
        </button>
      </header>
      <div className="nn-comments-body">
        {state.error === null ? null : (
          <p className="nn-comments-note" role="status">
            {state.error}
          </p>
        )}
        {missingSeq === props.focus.seq && missingSeq > 0 ? (
          <p className="nn-comments-note" role="status">
            This comment is no longer here.
          </p>
        ) : null}
        {state.access === 'read' ? (
          <p className="nn-comments-note">You can read the comments here, but not write.</p>
        ) : null}
        {filter === 'open' && canWrite ? (
          <div data-composer="new">
            <CommentComposer
              context={context}
              target={{ kind: 'new' }}
              label={draft?.anchor ? 'Comment on the selection' : 'New comment'}
              submitLabel="Comment"
            >
              {draft?.anchor ? (
                <div className="nn-quote" data-state="draft">
                  <q>{draft.anchor.quote}</q>
                  <button
                    type="button"
                    className="nn-icon-button"
                    aria-label="Comment on the page instead"
                    title="Comment on the page instead"
                    onClick={() => commentDrafts.setAnchor(scope, null)}
                  >
                    <Icon name="close" />
                  </button>
                </div>
              ) : null}
            </CommentComposer>
          </div>
        ) : null}
        {state.threads === null || state.access === 'unknown' ? null : (
          <StrandedComments
            scope={scope}
            threads={state.threads}
            canWrite={canWrite}
            filter={filter}
            onFilter={setFilter}
          />
        )}
        {state.threads === null ? (
          state.error === null ? (
            <p className="nn-comments-note" role="status">
              Loading comments…
            </p>
          ) : null
        ) : shown.length === 0 ? (
          <p className="nn-comments-note">
            {filter === 'open' ? 'No open comments.' : 'No resolved comments.'}
          </p>
        ) : null}
        <ul className="nn-thread-list">
          {shown.map((thread) => (
            <ThreadCard
              key={thread.id}
              context={context}
              thread={thread}
              userId={props.userId}
              canWrite={canWrite}
              isActive={thread.id === props.activeThreadId}
              isTextGone={props.goneThreadIds.has(thread.id)}
              actions={{
                remove: (threadId, commentId) => comments.remove(threadId, commentId),
                setResolved: (threadId, isResolved) => comments.setResolved(threadId, isResolved),
                showInPage: props.onShowInPage,
                activate: props.onActivate,
              }}
            />
          ))}
        </ul>
      </div>
    </aside>
  );
}
