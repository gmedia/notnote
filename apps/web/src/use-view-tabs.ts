import { useEffect, useRef, useState } from 'react';
import { formatRequestError } from './api.js';
import type {
  DatabaseClient,
  DatabasePropertyDto,
  DatabaseViewConfigDto,
  DatabaseViewDto,
} from './database-client.js';
import type { ColumnChange } from './column-edit.js';
import { changeOptionViews } from './property-config.js';
import type { OptionChange } from './property-config.js';
import { changeViews } from './column-edit.js';
import { moveColumnName } from './column-order.js';
import type { ColumnMoveDirection } from './column-order.js';
import type { RowsSource } from './rows-source.js';
import { isViewNotFound, putView, updateStoredView } from './saved-view-edit.js';
import type { ViewControlOptions, ViewControls } from './saved-view-model.js';
import { NO_LINES, storedViewRefusal } from './view-lines.js';
import type { ViewLines } from './view-lines.js';
import {
  EMPTY_FILTER_CONTROLS,
  GROUPABLE_LAYOUT_TYPES,
  PLAIN_TAB_ID,
  changeLayoutColumns,
  changeViewDraft,
  changeViewDraftOptions,
  clampColumnWidth,
  cleanLayoutForColumns,
  currentFiltersSorts,
  defaultViewDraft,
  forgetViewDraft,
  isViewDirty,
  layoutToDto,
  normalizeLayout,
  putViewDraft,
  readRememberedTabId,
  sameViewSettings,
  viewLayoutIssue,
  writeRememberedTabId,
} from './view-tabs-model.js';
import type {
  ViewDraft,
  ViewLayout,
  ViewLayoutType,
  ViewSettingsSnapshot,
} from './view-tabs-model.js';

export interface PanelViewApply {
  filter: ViewControls;
  lines: ViewLines;
  source: RowsSource;
  /** `load` loads rows for table or list; `board` lets the board load; `clear` empties the table. */
  mode: 'load' | 'board' | 'clear';
}

interface UseViewTabsArgs {
  client: DatabaseClient;
  workspaceId: string;
  dataSourceId: string;
  scopeKey: string;
  columns: readonly DatabasePropertyDto[];
  viewOptions: ViewControlOptions;
  locked: boolean;
  columnChange: ColumnChange | null;
  optionChange?: OptionChange | null;
  controls: ViewControls;
  lines: ViewLines;
  linesConfig: DatabaseViewConfigDto | null;
  controlsError: string | null;
  pagingView: DatabaseViewDto | undefined;
  getSource: () => RowsSource;
  onRunningChange: (running: boolean) => void;
  onApplyToPanel: (apply: PanelViewApply) => void;
  onViewChange: (viewId: string, view: DatabaseViewDto | null) => void;
}

type DialogState =
  | { scope: string; kind: 'add' }
  | {
      scope: string;
      kind: 'rename' | 'duplicate' | 'delete';
      viewId: string;
    };

type AddDraft = {
  name: string;
  layoutType: ViewLayoutType;
  groupBy: string;
};

const PLAIN_LAYOUT: ViewLayout = { type: 'table', hidden: [], widths: {} };
const GROUP_REQUIRED = 'A board view needs a group column of type select, status, or checkbox';
const settingsOf = (a: Pick<UseViewTabsArgs, 'controls' | 'linesConfig' | 'pagingView'>) => ({
  filter: a.controls,
  linesConfig: a.linesConfig,
  view: a.pagingView,
});

function browserStorage() {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

/** Owns the saved view tabs, per-view session settings, dialogs and view requests. */
export function useViewTabs(args: UseViewTabsArgs) {
  const { client, workspaceId, dataSourceId, scopeKey, columns, locked } = args;
  const argsRef = useRef(args);
  argsRef.current = args;
  const onRunningChange = args.onRunningChange;

  const [viewsState, setViewsState] = useState<{
    scope: string;
    items: readonly DatabaseViewDto[];
  }>({ scope: '', items: [] });
  const views = viewsState.scope === scopeKey ? viewsState.items : [];

  const [busyState, setBusyState] = useState({ scope: '', running: false });
  const busyRef = useRef({ scope: '', running: false });
  const setBusy = (running: boolean) => {
    busyRef.current = { scope: scopeRef.current, running };
    setBusyState(busyRef.current);
  };
  const running = busyState.scope === scopeKey ? busyState.running : dataSourceId !== '';

  const [activeTabState, setActiveTabState] = useState({ scope: '', id: PLAIN_TAB_ID });
  const activeTabId =
    activeTabState.scope === scopeKey && dataSourceId !== '' ? activeTabState.id : PLAIN_TAB_ID;
  const [layout, setLayout] = useState<ViewLayout>(PLAIN_LAYOUT);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const [errorState, setErrorState] = useState<{ scope: string; message: string } | null>(null);
  const error = errorState?.scope === scopeKey ? errorState.message : null;

  const [dialogState, setDialogState] = useState<DialogState | null>(null);
  const dialog = dialogState?.scope === scopeKey ? dialogState : null;
  const [addDraft, setAddDraft] = useState<AddDraft>({
    name: '',
    layoutType: 'table',
    groupBy: '',
  });
  const [nameDraft, setNameDraft] = useState('');

  const mountedRef = useRef(true);
  const scopeRef = useRef(scopeKey);
  scopeRef.current = scopeKey;
  const selectionSeqRef = useRef(0);
  const listSeqRef = useRef(0);
  const draftsRef = useRef<ReadonlyMap<string, ViewDraft>>(new Map());
  const sessionActiveTabRef = useRef(new Map<string, string>());
  const entryRef = useRef({ scope: scopeKey, restored: false, seq: 0 });
  if (entryRef.current.scope !== scopeKey) {
    entryRef.current = { scope: scopeKey, restored: false, seq: selectionSeqRef.current };
    setLayout((prev) => ({ type: prev.type, hidden: [], widths: {} }));
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    onRunningChange(running);
  }, [running, onRunningChange]);

  const setError = (message: string | null, scope = scopeRef.current) => {
    if (scope !== scopeRef.current) return;
    setErrorState(message === null ? null : { scope, message });
  };
  const isScopeNow = (scope: string) => mountedRef.current && scopeRef.current === scope;
  const updateViews = (
    change: (items: readonly DatabaseViewDto[]) => readonly DatabaseViewDto[],
  ) => {
    const scope = scopeRef.current;
    setViewsState((prev) => (prev.scope === scope ? { scope, items: change(prev.items) } : prev));
  };
  const removeViewEverywhere = (viewId: string) => {
    updateViews((items) => items.filter((view) => view.id !== viewId));
    draftsRef.current = forgetViewDraft(draftsRef.current, viewId);
  };
  const isGroupableName = (name: string | undefined) =>
    name !== undefined && groupableColumns.some((c) => c.name === name);
  const validGroupBy = (name: string) =>
    isGroupableName(name) ? name : (groupableColumns[0]?.name ?? '');
  const activateNewView = (view: DatabaseViewDto) => {
    selectionSeqRef.current += 1;
    activateView(view, true);
  };
  const pending = () =>
    (busyRef.current.scope === scopeRef.current && busyRef.current.running) || locked;

  const groupableColumns = columns.filter((c) => GROUPABLE_LAYOUT_TYPES.has(c.type));
  const activeView = views.find((view) => view.id === activeTabId);
  const layoutIssue = activeView === undefined ? null : viewLayoutIssue(activeView, columns);
  const dirty =
    activeView !== undefined &&
    layoutIssue === null &&
    isViewDirty({ ...settingsOf(args), layout, saved: activeView, columns });

  const applyDraftToPanel = (view: DatabaseViewDto | null, draft: ViewDraft) => {
    const cleanLayout = cleanLayoutForColumns(draft.layout, argsRef.current.columns);
    setLayout(cleanLayout);
    argsRef.current.onApplyToPanel({
      filter: draft.filter,
      lines: draft.lines,
      source: view !== null && draft.source.view !== undefined ? { view } : draft.source,
      mode: cleanLayout.type === 'board' ? 'board' : 'load',
    });
  };

  const rememberTab = (id: string, remember: boolean) => {
    const scope = scopeRef.current;
    setActiveTabState({ scope, id });
    sessionActiveTabRef.current.set(scope, id);
    if (remember) writeRememberedTabId(browserStorage(), workspaceId, dataSourceId, id);
    setError(null);
  };
  const applyEmptyPanel = (mode: 'load' | 'clear') => {
    argsRef.current.onApplyToPanel({
      filter: EMPTY_FILTER_CONTROLS,
      lines: NO_LINES,
      source: {},
      mode,
    });
  };

  const activatePlainTab = (remember: boolean) => {
    rememberTab(PLAIN_TAB_ID, remember);
    setLayout(PLAIN_LAYOUT);
    applyEmptyPanel('load');
  };

  const activateView = (view: DatabaseViewDto, remember: boolean) => {
    if (view.dataSourceId !== argsRef.current.dataSourceId)
      return void setError('This view cannot be applied: it belongs to another database');
    rememberTab(view.id, remember);
    if (viewLayoutIssue(view, argsRef.current.columns) !== null) {
      setLayout(
        cleanLayoutForColumns(normalizeLayout(view.config.layout), argsRef.current.columns),
      );
      applyEmptyPanel('clear');
      return;
    }
    const draft =
      draftsRef.current.get(view.id) ??
      defaultViewDraft(view, argsRef.current.columns, argsRef.current.viewOptions);
    draftsRef.current = putViewDraft(draftsRef.current, view.id, draft);
    applyDraftToPanel(view, draft);
  };

  const selectTab = (tabId: string) => {
    if (locked || argsRef.current.dataSourceId === '') return;
    if (tabId === activeTabId && activeTabState.scope === scopeKey) return;
    selectionSeqRef.current += 1;
    if (activeTabId !== PLAIN_TAB_ID && activeTabState.scope === scopeKey)
      draftsRef.current = putViewDraft(draftsRef.current, activeTabId, {
        filter: argsRef.current.controls,
        lines: argsRef.current.lines,
        source: argsRef.current.getSource(),
        layout,
      });
    if (tabId === PLAIN_TAB_ID) activatePlainTab(true);
    else {
      const view = views.find((item) => item.id === tabId);
      if (view !== undefined) activateView(view, true);
    }
  };

  useEffect(() => {
    const scope = scopeKey;
    if (dataSourceId === '') {
      setViewsState({ scope, items: [] });
      setBusy(false);
      return;
    }
    let cancelled = false;
    const seq = ++listSeqRef.current;
    setBusy(true);
    if (args.columnChange !== null) {
      const change = args.columnChange;
      setViewsState((prev) =>
        prev.scope === scope ? { scope, items: changeViews(prev.items, change) } : prev,
      );
      const nextDrafts = new Map<string, ViewDraft>();
      for (const [key, draft] of draftsRef.current) {
        nextDrafts.set(key, changeViewDraft(draft, change));
      }
      draftsRef.current = nextDrafts;
      setLayout((prev) => changeLayoutColumns(prev, change));
    }
    const optionChange = args.optionChange ?? null;
    if (optionChange !== null) {
      setViewsState((prev) =>
        prev.scope === scope ? { scope, items: changeOptionViews(prev.items, optionChange) } : prev,
      );
      const nextDrafts = new Map<string, ViewDraft>();
      for (const [key, draft] of draftsRef.current) {
        nextDrafts.set(key, changeViewDraftOptions(draft, optionChange));
      }
      draftsRef.current = nextDrafts;
    }
    const columnChange = args.columnChange;
    const current = () => !cancelled && isScopeNow(scope) && seq === listSeqRef.current;
    const load = async () => {
      try {
        const loaded = await client.listViews(dataSourceId);
        if (!current()) return;
        const items = columnChange !== null ? changeViews(loaded, columnChange) : loaded;
        setViewsState({ scope, items });
        const entry = entryRef.current;
        if (!entry.restored && entry.seq === selectionSeqRef.current) {
          entry.restored = true;
          const wanted =
            sessionActiveTabRef.current.get(scope) ??
            readRememberedTabId(browserStorage(), workspaceId, dataSourceId);
          const target = items.find(
            (view) => view.id === wanted && view.dataSourceId === dataSourceId,
          );
          if (target !== undefined) activateView(target, false);
          else if (layoutRef.current.type !== 'board') setLayout(PLAIN_LAYOUT);
        }
      } catch (err) {
        if (current()) setError(formatRequestError(err), scope);
      } finally {
        if (current()) setBusy(false);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [client, dataSourceId, scopeKey, args.columnChange, args.optionChange]);

  const runAction = async <T>(
    request: () => Promise<T>,
    apply: (result: T, scope: string) => void,
    onError?: (err: unknown, scope: string) => boolean,
  ) => {
    const scope = scopeRef.current;
    setError(null, scope);
    setBusy(true);
    listSeqRef.current += 1;
    try {
      const result = await request();
      if (isScopeNow(scope)) apply(result, scope);
    } catch (err) {
      if (isScopeNow(scope)) {
        const handled = onError?.(err, scope) === true;
        if (!handled) setError(formatRequestError(err), scope);
      }
    } finally {
      if (isScopeNow(scope)) setBusy(false);
    }
  };

  const dropViewLocally = (viewId: string, scope: string, err?: unknown) => {
    removeViewEverywhere(viewId);
    setDialogState(null);
    const wasActive =
      (activeTabState.scope === scope && activeTabState.id === viewId) ||
      argsRef.current.pagingView?.id === viewId;
    if (wasActive) activatePlainTab(true);
    if (err !== undefined) setError(formatRequestError(err), scope);
  };

  const viewGoneHandler = (viewId: string) => (err: unknown, scope: string) => {
    if (!isViewNotFound(err) || !isScopeNow(scope)) return false;
    dropViewLocally(viewId, scope, err);
    return true;
  };

  const readValidName = (raw: string) => {
    const trimmed = raw.trim();
    if (trimmed !== '') return trimmed;
    setError('View name must not be empty');
    return null;
  };

  const openAdd = () => {
    if (pending() || dataSourceId === '') return;
    setError(null);
    setAddDraft((prev) => ({ ...prev, groupBy: validGroupBy(prev.groupBy) }));
    setDialogState({ scope: scopeKey, kind: 'add' });
  };

  const openViewDialog = (kind: 'rename' | 'duplicate' | 'delete', view: DatabaseViewDto) => {
    if (pending()) return;
    setError(null);
    if (kind !== 'delete') setNameDraft(kind === 'rename' ? view.name : `${view.name} copy`);
    setDialogState({ scope: scopeKey, kind, viewId: view.id });
  };

  const closeDialog = () => {
    if (busyRef.current.scope === scopeRef.current && busyRef.current.running) return;
    setDialogState(null);
    setError(null);
  };

  const submitAdd = async () => {
    if (pending() || dialog?.kind !== 'add') return;
    const name = readValidName(addDraft.name);
    if (name === null) return;
    const a = argsRef.current;
    if (a.controlsError !== null) return void setError(a.controlsError);
    if (addDraft.layoutType === 'board' && !isGroupableName(addDraft.groupBy))
      return void setError(GROUP_REQUIRED);
    const rawLayout = { type: addDraft.layoutType, groupBy: addDraft.groupBy };
    const newLayout = cleanLayoutForColumns(normalizeLayout(rawLayout), a.columns);
    const fs = currentFiltersSorts(settingsOf(a));
    const config = { filters: fs.filters, sorts: fs.sorts, layout: layoutToDto(newLayout) };
    await runAction(
      () => client.createView(a.dataSourceId, { name, config }),
      (created) => {
        updateViews((items) => putView(items, created));
        setAddDraft((prev) => ({ ...prev, name: '' }));
        setDialogState(null);
        activateNewView(created);
      },
    );
  };

  const submitNamedView = async (kind: 'rename' | 'duplicate') => {
    if (pending() || dialog?.kind !== kind) return;
    const viewId = dialog.viewId;
    const name = readValidName(nameDraft);
    if (name === null) return;
    const request = () =>
      kind === 'rename'
        ? client.updateView(dataSourceId, viewId, { name })
        : client.duplicateView(dataSourceId, viewId, name);
    await runAction(
      request,
      (saved) => {
        updateViews((items) => putView(items, saved));
        setNameDraft('');
        setDialogState(null);
        if (kind === 'rename') argsRef.current.onViewChange(viewId, saved);
        else activateNewView(saved);
      },
      viewGoneHandler(viewId),
    );
  };

  const confirmDelete = async () => {
    if (pending() || dialog?.kind !== 'delete') return;
    const viewId = dialog.viewId;
    await runAction(
      () => client.deleteView(dataSourceId, viewId),
      (_done, scope) => dropViewLocally(viewId, scope),
      viewGoneHandler(viewId),
    );
  };

  const saveForEveryone = async () => {
    if (pending() || activeView === undefined || layoutIssue !== null) return;
    const a = argsRef.current;
    if (a.controlsError !== null) return void setError(a.controlsError);
    const layoutForSave = cleanLayoutForColumns(layout, a.columns);
    if (layoutForSave.type === 'board' && !isGroupableName(layoutForSave.groupBy))
      return void setError(GROUP_REQUIRED);
    const viewId = activeView.id;
    const sentSettings = { ...settingsOf(a), layout: layoutRef.current };
    const previous = a.linesConfig === null ? undefined : activeView.config;
    const request = () =>
      updateStoredView(client, dataSourceId, viewId, a.controls, {
        lines: a.linesConfig,
        layout: layoutToDto(layoutForSave),
        refusal: (stored) => storedViewRefusal(stored, argsRef.current.columns, previous),
      });
    await runAction(
      request,
      (result, scope) => {
        setViewsState({ scope, items: result.views });
        if (result.error !== null) return void setError(result.error, scope);
        setError(null, scope);
        const updated = result.views.find((view) => view.id === viewId);
        const now = argsRef.current;
        const unchanged =
          now.controlsError === null &&
          sameViewSettings({ ...settingsOf(now), layout: layoutRef.current }, sentSettings);
        if (updated !== undefined && unchanged) {
          const draft = defaultViewDraft(updated, now.columns, now.viewOptions);
          draftsRef.current = putViewDraft(draftsRef.current, viewId, draft);
          applyDraftToPanel(updated, draft);
        }
      },
      viewGoneHandler(viewId),
    );
  };

  const resetView = () => {
    if (pending() || activeView === undefined || layoutIssue !== null) return;
    const draft = defaultViewDraft(activeView, columns, args.viewOptions);
    draftsRef.current = putViewDraft(draftsRef.current, activeView.id, draft);
    setError(null);
    applyDraftToPanel(activeView, draft);
  };

  const reorderTab = async (viewId: string, direction: ColumnMoveDirection) => {
    if (pending()) return;
    const nextIds = moveColumnName(
      views.map((view) => view.id),
      viewId,
      direction,
    );
    if (nextIds === null) return;
    const reorder = client.reorderViews;
    if (reorder === undefined) return void setError('The API cannot reorder views');
    await runAction(
      () => reorder(dataSourceId, nextIds),
      (ordered, scope) => setViewsState({ scope, items: ordered }),
    );
  };

  const setColumnHidden = (name: string, hidden: boolean) => {
    const column = columns.find((item) => item.name === name);
    if (column === undefined || column.type === 'title') return;
    setLayout((prev) =>
      prev.hidden.includes(name) === hidden
        ? prev
        : {
            ...prev,
            hidden: hidden ? [...prev.hidden, name] : prev.hidden.filter((n) => n !== name),
          },
    );
  };

  const setColumnWidth = (name: string, width: number) => {
    const nextWidth = clampColumnWidth(width);
    setLayout((prev) =>
      prev.widths[name] === nextWidth
        ? prev
        : { ...prev, widths: { ...prev.widths, [name]: nextWidth } },
    );
  };

  const setGroupBy = (name: string) => {
    setLayout((prev) => (prev.groupBy === name ? prev : { ...prev, groupBy: name }));
  };

  const resetToPlainLayout = () => {
    selectionSeqRef.current += 1;
    setActiveTabState({ scope: scopeRef.current, id: PLAIN_TAB_ID });
    setLayout(PLAIN_LAYOUT);
    setDialogState(null);
    setError(null);
  };

  return {
    views,
    viewsRunning: running,
    activeTabId,
    activeView,
    dirty,
    layout,
    layoutIssue,
    error,
    dialog,
    addDraft,
    nameDraft,
    groupableColumns,
    selectTab,
    openPlainTable: () => activatePlainTab(true),
    saveForEveryone: () => void saveForEveryone(),
    resetView,
    setColumnHidden,
    setColumnWidth,
    setGroupBy,
    reorderTab: (viewId: string, d: ColumnMoveDirection) => void reorderTab(viewId, d),
    resetToPlainLayout,
    openAdd,
    openViewDialog,
    closeDialog,
    submitAdd: () => void submitAdd(),
    submitRename: () => void submitNamedView('rename'),
    submitDuplicate: () => void submitNamedView('duplicate'),
    confirmDelete: () => void confirmDelete(),
    setAddName: (name: string) => setAddDraft((prev) => ({ ...prev, name })),
    setAddLayout: (layoutType: ViewLayoutType) =>
      setAddDraft((prev) => ({
        ...prev,
        layoutType,
        groupBy: layoutType === 'board' ? validGroupBy(prev.groupBy) : prev.groupBy,
      })),
    setAddGroup: (groupBy: string) => setAddDraft((prev) => ({ ...prev, groupBy })),
    setNameDraft,
  };
}

export type ViewTabsController = ReturnType<typeof useViewTabs>;
