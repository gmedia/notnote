import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { RefObject } from 'react';
import { createCommentClient } from './comments/client.js';
import { findDeniedMembers } from './comments/denied-members.js';
import { commentDrafts } from './comments/drafts.js';
import type { DraftScope } from './comments/drafts.js';
import { PageComments } from './comments/page-comments.js';
import { stubUserId } from './comments/stub-user.js';
import type { CommentAnchor } from './comments/types.js';
import type { CommentSurface } from './components/editor/comment-surface.js';
import type { PanelFocus } from './components/comments/comments-panel.js';
import { createGrantClient } from './grant-client.js';

/** The highlight of the text that a new comment is being written about. */
const DRAFT_ID = 'draft';
const NONE: ReadonlySet<string> = new Set();

export interface PageCommentsTarget {
  readonly workspaceId: string;
  readonly pageId: string;
  readonly subject: string;
}

export interface PageCommentsView {
  readonly comments: PageComments;
  readonly scope: DraftScope;
  readonly userId: string;
  readonly isOpen: boolean;
  readonly focus: PanelFocus;
  readonly activeThreadId: string | null;
  readonly goneThreadIds: ReadonlySet<string>;
  readonly buttonRef: RefObject<HTMLButtonElement | null>;
  readonly surface: CommentSurface;
  readonly toggle: () => void;
  readonly open: () => void;
  readonly close: () => void;
  /** Closes the panel and leaves the focus where it goes next. */
  readonly hide: () => void;
  readonly activate: (threadId: string) => void;
  readonly showInPage: (threadId: string) => void;
}

interface PanelState {
  readonly key: string;
  readonly isOpen: boolean;
  readonly focus: PanelFocus;
  readonly activeThreadId: string | null;
  readonly reveal: CommentSurface['reveal'];
}

const closed = (key: string): PanelState => ({
  key,
  isOpen: false,
  focus: { seq: 0, target: 'panel' },
  activeThreadId: null,
  reveal: null,
});

/** Comments that should open once their page is on screen, for example from the inbox. */
interface PanelRequest {
  readonly seq: number;
  readonly scopeKey: string;
  readonly pageId: string;
  /** `null` opens the panel only. */
  readonly threadId: string | null;
}

export interface UsePageCommentsOptions {
  readonly workspaceId: string | null;
  readonly pageId: string | null;
  readonly subject: string;
  /** Counts pages closed because access ended; the comments start again then. */
  readonly accessEndings: number;
  /** The parents of the page, the nearest first. */
  readonly parentIds: readonly string[];
  /** A narrow screen shows the panel over the page. */
  readonly isNarrow: boolean;
}

export interface PageCommentsControl {
  /** `null` without an open page. */
  readonly page: PageCommentsView | null;
  /** Opens the panel, and a thread in it, as soon as this page is open. */
  readonly showOn: (pageId: string, threadId: string | null) => void;
}

export function usePageComments(options: UsePageCommentsOptions): PageCommentsControl {
  const { workspaceId, pageId: openPageId, subject: user, accessEndings } = options;
  const target: PageCommentsTarget | null =
    workspaceId === null || openPageId === null
      ? null
      : { workspaceId, pageId: openPageId, subject: user };
  const key = target === null ? '' : JSON.stringify([target, accessEndings]);
  const scopeKey = JSON.stringify([workspaceId, user]);
  const parentsRef = useRef(options.parentIds);
  parentsRef.current = options.parentIds;
  const [request, setRequest] = useState<PanelRequest | null>(null);
  const comments = useMemo(() => {
    if (target === null) return null;
    const { workspaceId, pageId, subject } = target;
    return new PageComments({
      client: createCommentClient({ workspaceId, subject }),
      pageId,
      deniedMembers: () => {
        const grants = createGrantClient({ workspaceId, subject });
        return findDeniedMembers([pageId, ...parentsRef.current], (id) =>
          grants.listPageGrants(id),
        );
      },
    });
  }, [key]);

  const [stored, setPanel] = useState<PanelState>(() => closed(key));
  // What was chosen on another page counts for nothing here.
  const panel = stored.key === key ? stored : closed(key);
  const [gone, setGone] = useState<{ key: string; ids: ReadonlySet<string> }>({ key, ids: NONE });
  const buttonRef = useRef<HTMLButtonElement>(null);
  const returnRef = useRef<Element | null>(null);
  const seqRef = useRef(0);
  const servedRef = useRef(0);

  useEffect(() => {
    if (comments === null) return;
    comments.start();
    return () => comments.stop();
  }, [comments]);
  useEffect(() => comments?.setPanelOpen(panel.isOpen), [comments, panel.isOpen]);

  const state = useSyncExternalStore(
    (listener) => comments?.subscribe(listener) ?? (() => {}),
    () => comments?.getState() ?? null,
    () => comments?.getState() ?? null,
  );
  const drafts = useSyncExternalStore(
    commentDrafts.subscribe,
    commentDrafts.getAll,
    commentDrafts.getAll,
  );

  const change = (next: Partial<PanelState>): void =>
    setPanel((current) => ({ ...(current.key === key ? current : closed(key)), ...next }));

  const open = (focus: PanelFocus['target'] = 'panel', more: Partial<PanelState> = {}): void => {
    const active = document.activeElement;
    if (!panel.isOpen && !active?.closest('.nn-comments, dialog')) returnRef.current = active;
    seqRef.current += 1;
    change({ isOpen: true, focus: { seq: seqRef.current, target: focus }, ...more });
  };

  const close = (): void => {
    change({ isOpen: false, activeThreadId: null });
    const back = returnRef.current;
    returnRef.current = null;
    // After the panel is gone and the page is no longer inert.
    requestAnimationFrame(() => {
      if (back instanceof HTMLElement && back !== document.body) back.focus();
      // The place can be gone or hidden, like the inbox entry of a drawer that has closed.
      if (document.activeElement !== back || back === document.body) buttonRef.current?.focus();
    });
  };

  const revealOf = (threadId: string): CommentSurface['reveal'] => {
    seqRef.current += 1;
    return { threadId, seq: seqRef.current };
  };

  useEffect(() => {
    if (request === null || servedRef.current === request.seq) return;
    if (request.scopeKey !== scopeKey || target?.pageId !== request.pageId) return;
    servedRef.current = request.seq;
    returnRef.current = null;
    const { threadId } = request;
    if (threadId === null) open();
    else open({ threadId }, { activeThreadId: threadId, reveal: revealOf(threadId) });
  }, [request, key]);

  // An open thread that was resolved or deleted is no longer the chosen one, and its highlight ends.
  const activeId = panel.activeThreadId;
  const isActiveOpen =
    state?.threads?.some(({ id, resolvedAt }) => id === activeId && resolvedAt === null) === true;
  const openActiveRef = useRef<string | null>(null);
  useEffect(() => {
    const wasOpen = openActiveRef.current !== null && openActiveRef.current === activeId;
    openActiveRef.current = isActiveOpen ? activeId : null;
    if (wasOpen && !isActiveOpen) change({ activeThreadId: null });
  }, [activeId, isActiveOpen]);

  const showOn = (pageId: string, threadId: string | null): void =>
    setRequest((current) => ({ seq: (current?.seq ?? 0) + 1, scopeKey, pageId, threadId }));

  if (comments === null || target === null || state === null) return { page: null, showOn };

  const scope: DraftScope = target;
  const anchors = new Map<string, CommentAnchor>();
  for (const thread of state.threads ?? []) {
    const isShown = thread.resolvedAt === null || thread.id === panel.activeThreadId;
    if (thread.anchor !== null && isShown) anchors.set(thread.id, thread.anchor);
  }
  const draftAnchor = drafts.find(
    ({ scope: s, target: t, anchor }) =>
      anchor !== null &&
      t.kind === 'new' &&
      s.pageId === target.pageId &&
      s.workspaceId === target.workspaceId &&
      s.subject === target.subject,
  )?.anchor;
  if (panel.isOpen && draftAnchor) anchors.set(DRAFT_ID, draftAnchor);

  const surface: CommentSurface = {
    anchors,
    activeThreadId: draftAnchor && panel.isOpen ? DRAFT_ID : panel.activeThreadId,
    canComment: state.access === 'write',
    reveal: panel.reveal,
    onComment: (anchor) => {
      commentDrafts.setAnchor(scope, anchor);
      open('new', { activeThreadId: null });
    },
    onSelectThread: (threadId) => {
      if (threadId !== DRAFT_ID) open({ threadId }, { activeThreadId: threadId });
    },
    onMissing: (ids) => {
      const missing = [...ids].filter((id) => id !== DRAFT_ID);
      setGone((current) => {
        const same =
          current.key === key &&
          current.ids.size === missing.length &&
          missing.every((id) => current.ids.has(id));
        return same ? current : { key, ids: new Set(missing) };
      });
    },
  };

  const page: PageCommentsView = {
    comments,
    scope,
    userId: stubUserId(target.subject),
    isOpen: panel.isOpen,
    focus: panel.focus,
    activeThreadId: panel.activeThreadId,
    goneThreadIds: gone.key === key ? gone.ids : NONE,
    buttonRef,
    surface,
    toggle: () => (panel.isOpen ? close() : open()),
    open: () => open(),
    close,
    hide: () => {
      returnRef.current = null;
      change({ isOpen: false, activeThreadId: null });
    },
    activate: (threadId) => {
      if (panel.activeThreadId !== threadId) change({ activeThreadId: threadId });
    },
    showInPage: (threadId) => {
      change({
        activeThreadId: threadId,
        reveal: revealOf(threadId),
        ...(options.isNarrow ? { isOpen: false } : {}),
      });
      // The panel covered the text and is gone now.
      if (options.isNarrow) requestAnimationFrame(() => buttonRef.current?.focus());
    },
  };
  return { page, showOn };
}
