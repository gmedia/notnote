import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactElement } from 'react';
import type { Editor } from '@tiptap/core';
import { MentionSearchController } from '../../page-mention-search.js';
import type { MentionSearchState } from '../../page-mention-search.js';
import {
  MENTION_TITLE_NOTE,
  createPageLabel,
  filterMentionPages,
  mentionScopeKey,
  mergeMentionPages,
} from '../../page-mentions.js';
import type { MentionState, MentionTriggerKind } from '../../page-mentions.js';
import { createHttpSearchClient } from '../../search-client.js';
import { pageDisplayTitle } from '../../tree-model.js';
import type { PageDto } from '../../types.js';
import { Icon } from '../icons.js';
import { PageGlyph } from '../page-glyph.js';
import { readMentionTrigger, insertPageMention } from '../../editor/page-mentions.js';
import { textBox, useFloating } from './use-editor.js';

interface PageMentionMenuProps {
  readonly editor: Editor;
  readonly mentions: MentionState;
}

interface Trigger {
  readonly from: number;
  readonly kind: MentionTriggerKind;
  readonly query: string;
  readonly triggerLength: number;
}

type Choice =
  | { readonly kind: 'page'; readonly page: PageDto }
  | { readonly kind: 'create'; readonly title: string };

interface CreateRequest {
  readonly token: number;
  readonly scopeKey: string;
  readonly trigger: Trigger;
}

function currentTrigger(editor: Editor): Trigger | null {
  const trigger = readMentionTrigger(editor);
  if (!trigger.active || trigger.kind === null) return null;
  return {
    from: editor.state.selection.from - trigger.triggerLength,
    kind: trigger.kind,
    query: trigger.query,
    triggerLength: trigger.triggerLength,
  };
}

const sameTrigger = (a: Trigger | null, b: Trigger | null): boolean =>
  a?.from === b?.from &&
  a?.query === b?.query &&
  a?.kind === b?.kind &&
  a?.triggerLength === b?.triggerLength;

const pageItemId = (pageId: string): string => `nn-mention-page-${pageId}`;
const CREATE_ITEM_ID = 'nn-mention-create';

/** The focus stays in the text, so the keys are taken before the editor gets them. */
export function PageMentionMenu({ editor, mentions }: PageMentionMenuProps): ReactElement | null {
  const [trigger, setTrigger] = useState<Trigger | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [isCreating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const dismissed = useRef<Trigger | null>(null);
  const mounted = useRef(true);
  const createToken = useRef(0);
  const activeCreate = useRef<CreateRequest | null>(null);
  const surface = mentions.surface;
  const scopeKey = mentionScopeKey(surface);
  const treeGeneration = mentions.treeGeneration;
  const accessRevision = mentions.accessRevision;
  const triggerRef = useRef<Trigger | null>(trigger);
  triggerRef.current = trigger;
  useSyncExternalStore(mentions.subscribe, mentions.getVersion, mentions.getVersion);

  const client = useMemo(
    () => createHttpSearchClient({ subject: surface.subject }),
    [surface.subject],
  );
  const [search, setSearch] = useState<MentionSearchState>({
    scopeKey: '',
    query: '',
    results: null,
    status: 'idle',
    generation: 0,
    token: { treeGeneration: 0, revision: 0 },
  });
  const controller = useMemo(
    () =>
      new MentionSearchController({
        searchPages: (workspaceId, query) => client.searchPages(workspaceId, query),
        onChange: setSearch,
      }),
    [client],
  );
  useEffect(() => () => controller.dispose(), [controller]);
  useEffect(() => {
    if (trigger === null) {
      controller.cancel();
      return;
    }
    controller.update(
      {
        workspaceId: surface.workspaceId,
        subject: surface.subject,
        pageId: surface.pageId,
        databaseId: surface.databaseId ?? '',
      },
      trigger.query,
      mentions.captureAccessToken(),
    );
  }, [controller, trigger === null, trigger?.query, scopeKey, treeGeneration, accessRevision]);

  useEffect(() => {
    const sync = (): void => {
      const next = currentTrigger(editor);
      if (next !== null && sameTrigger(next, dismissed.current)) return;
      dismissed.current = null;
      setTrigger((previous) => (sameTrigger(previous, next) ? previous : next));
    };
    editor.on('transaction', sync);
    editor.on('update', sync);
    return () => {
      editor.off('transaction', sync);
      editor.off('update', sync);
    };
  }, [editor]);

  const query = trigger?.query;
  useEffect(() => setActiveIndex(0), [query, trigger?.kind, trigger?.from]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    setCreateError(null);
    return () => {
      activeCreate.current = null;
      createToken.current += 1;
    };
  }, [query, trigger?.kind, trigger?.from, trigger?.triggerLength, scopeKey, editor]);

  const localPages =
    trigger === null
      ? []
      : filterMentionPages(mentions.pages, trigger.query, mentions.recentPageIds).filter(
          (page) => !mentions.isKnownUnavailable(page.id),
        );
  const hasRemote =
    trigger !== null &&
    search.scopeKey === scopeKey &&
    search.generation === treeGeneration &&
    search.token.treeGeneration === treeGeneration &&
    search.token.revision === accessRevision &&
    search.query === trigger.query &&
    search.status === 'ready' &&
    search.results !== null;
  const pages =
    trigger === null
      ? []
      : hasRemote && search.results !== null
        ? mergeMentionPages(
            search.results.filter((page) => !mentions.isKnownUnavailable(page.id)),
            localPages,
            trigger.query,
          )
        : localPages;
  const choices: readonly Choice[] =
    trigger === null
      ? []
      : [
          ...pages.map((page): Choice => ({ kind: 'page', page })),
          { kind: 'create', title: trigger.query.trim() },
        ];
  const safeIndex =
    choices.length === 0 ? -1 : Math.max(0, Math.min(activeIndex, choices.length - 1));
  const active = safeIndex >= 0 ? choices[safeIndex] : undefined;
  const isOpen = trigger !== null && active !== undefined;

  const close = (): void => {
    activeCreate.current = null;
    createToken.current += 1;
    dismissed.current = currentTrigger(editor);
    setTrigger(null);
  };
  const choosePage = (page: PageDto): void => {
    activeCreate.current = null;
    createToken.current += 1;
    const now = readMentionTrigger(editor);
    if (!now.active) {
      setTrigger(null);
      return;
    }
    const inTree = mentions.pages.some((candidate) => candidate.id === page.id);
    const token = inTree ? mentions.captureAccessToken() : search.token;
    const confirmed = mentions.rememberAccessiblePage(page, token);
    if (!confirmed && !inTree) {
      setTrigger(null);
      return;
    }
    insertPageMention(editor, now, page);
    setTrigger(null);
  };
  const isCurrentCreate = (request: CreateRequest): boolean =>
    activeCreate.current?.token === request.token &&
    mentionScopeKey(mentions.surface) === request.scopeKey &&
    triggerRef.current !== null &&
    sameTrigger(triggerRef.current, request.trigger);
  const clearCreate = (request: CreateRequest): void => {
    if (activeCreate.current?.token === request.token) activeCreate.current = null;
  };
  const chooseCreate = (): void => {
    if (trigger === null || isCreating) return;
    const requestedTrigger = trigger;
    const requestedQuery = requestedTrigger.query;
    createToken.current += 1;
    const request: CreateRequest = {
      token: createToken.current,
      scopeKey,
      trigger: requestedTrigger,
    };
    activeCreate.current = request;
    setCreating(true);
    setCreateError(null);
    void mentions.createChildPage(requestedQuery.trim()).then(
      (page) => {
        if (!mounted.current || editor.isDestroyed) return;
        setCreating(false);
        const stillCurrent = isCurrentCreate(request);
        clearCreate(request);
        if (!stillCurrent) return;
        if (page === null) {
          setCreateError('Could not create the page.');
          return;
        }
        if (!mentions.isAccessiblePage(page.id)) {
          setTrigger(null);
          return;
        }
        const now = readMentionTrigger(editor);
        const liveFrom = editor.state.selection.from - now.triggerLength;
        if (
          !now.active ||
          now.kind !== requestedTrigger.kind ||
          now.query !== requestedQuery ||
          now.triggerLength !== requestedTrigger.triggerLength ||
          liveFrom !== requestedTrigger.from
        ) {
          close();
          return;
        }
        insertPageMention(editor, now, page);
        setTrigger(null);
      },
      () => {
        if (!mounted.current || editor.isDestroyed) return;
        setCreating(false);
        const stillCurrent = isCurrentCreate(request);
        clearCreate(request);
        if (!stillCurrent) return;
        setCreateError('Could not create the page.');
      },
    );
  };
  const choose = (choice: Choice): void => {
    if (choice.kind === 'page') choosePage(choice.page);
    else chooseCreate();
  };

  const onKey = useRef<(event: KeyboardEvent) => void>(() => undefined);
  onKey.current = (event) => {
    if (!isOpen || active === undefined || event.isComposing) return;
    const index = choices.indexOf(active);
    switch (event.key) {
      case 'Escape':
        close();
        break;
      case 'ArrowDown':
        setActiveIndex((index + 1) % choices.length);
        break;
      case 'ArrowUp':
        setActiveIndex((index - 1 + choices.length) % choices.length);
        break;
      case 'Enter':
      case 'Tab':
        choose(active);
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  };
  useEffect(() => {
    const { dom } = editor.view;
    const listener = (event: KeyboardEvent): void => onKey.current(event);
    dom.addEventListener('keydown', listener, { capture: true });
    return () => dom.removeEventListener('keydown', listener, { capture: true });
  }, [editor]);

  const activeId =
    isOpen && active !== undefined
      ? active.kind === 'page'
        ? pageItemId(active.page.id)
        : CREATE_ITEM_ID
      : null;
  useEffect(() => {
    if (activeId === null) return;
    const { dom } = editor.view;
    dom.setAttribute('aria-activedescendant', activeId);
    document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' });
    return () => dom.removeAttribute('aria-activedescendant');
  }, [editor, activeId]);

  const { ref, style } = useFloating<HTMLDivElement>({
    anchor: () => {
      const { from } = editor.state.selection;
      return trigger === null || trigger.from > from ? null : textBox(editor, trigger.from, from);
    },
    prefer: 'below',
  });
  if (!isOpen || trigger === null || active === undefined) return null;
  return (
    <div
      ref={ref}
      className="nn-menu nn-floating"
      style={style}
      data-testid="mention-menu"
      role="menu"
      aria-label="Mention page"
    >
      {pages.length > 0 ? (
        <div role="group" aria-label="Pages">
          <div className="nn-menu-title" aria-hidden="true">
            {trigger.query.trim() === '' ? 'Recent pages' : 'Pages'}
          </div>
          {pages.map((page) => (
            <button
              key={page.id}
              id={pageItemId(page.id)}
              type="button"
              role="menuitem"
              tabIndex={-1}
              data-page-id={page.id}
              data-highlighted={
                active.kind === 'page' && active.page.id === page.id ? 'true' : 'false'
              }
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choosePage(page)}
            >
              <PageGlyph icon={page.icon} />
              <span className="nn-menu-label">{pageDisplayTitle(page.title)}</span>
            </button>
          ))}
        </div>
      ) : null}
      <div role="group" aria-label="Create">
        <button
          id={CREATE_ITEM_ID}
          type="button"
          role="menuitem"
          tabIndex={-1}
          data-action="create-page"
          data-highlighted={active.kind === 'create' ? 'true' : 'false'}
          disabled={isCreating}
          onMouseDown={(event) => event.preventDefault()}
          onClick={chooseCreate}
        >
          <Icon name="plus" />
          <span className="nn-menu-label">
            {isCreating ? 'Creating…' : createPageLabel(trigger.query)}
          </span>
        </button>
      </div>
      <div className="nn-mention-note">{MENTION_TITLE_NOTE}</div>
      {createError !== null ? (
        <div className="nn-mention-error" role="alert">
          {createError}
        </div>
      ) : null}
    </div>
  );
}
