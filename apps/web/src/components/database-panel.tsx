import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactElement } from 'react';
import {
  filterRequestFor,
  hasRelativeDateFilter,
  isViewRefused,
  rowsErrorMessage,
} from '../active-view.js';
import type { FilterRequest } from '../active-view.js';
import { formatRequestError } from '../api.js';
import { showNewerValues } from '../cell-saves.js';
import { changeFilter, changeLines, changeRows, changeRowsSource } from '../column-edit.js';
import type { ColumnChange } from '../column-edit.js';
import { NO_SELECTION, keepLoadedRows } from '../bulk-rows.js';
import { databaseChanges } from '../database-changes.js';
import { createDatabaseClient } from '../database-client.js';
import { buildFormulaPreview } from '../formula-preview.js';
import type {
  DatabaseItemDto,
  DatabaseRowDto,
  DatabaseRowsPage,
  DatabaseViewConfigDto,
  DatabaseViewDto,
  RowFilterParams,
} from '../database-client.js';
import {
  filterOperatorLabel,
  filterOperatorsFor,
  keepOrFirstOperator,
} from '../filter-operators.js';
import type { RowHost } from '../open-row-model.js';
import { hasSort, keepRowOrder } from '../row-order.js';
import {
  ROWS_PAGE_SIZE,
  appendNewRows,
  failRowsRequest,
  finishRowsPage,
  firstRowsPaging,
  startRowsRequest,
} from '../rows-paging.js';
import {
  NO_ROWS,
  firstPagePaging,
  isSameSource,
  loadFirstRows,
  loadRowsPage,
  loadRowsUpTo,
  rowsSourceKey,
} from '../rows-source.js';
import type { RowsSource } from '../rows-source.js';
import type { RowsReload } from '../use-cell-edits.js';
import {
  changeOptionControls,
  changeOptionLines,
  changeOptionRows,
  changeOptionRowsSource,
} from '../property-config.js';
import type { OptionChange } from '../property-config.js';
import { useColumnChange } from '../use-column-change.js';
import { useOpenRelatedRow } from '../use-open-related.js';
import { useColumnMove } from '../use-column-move.js';
import { useDatabaseCellSaves } from '../use-database-cell-saves.js';
import { usePanelViewOptions, useRenameDatabase } from '../use-database-panel.js';
import { useBoardSource } from '../use-board-rows.js';
import { useViewTabs } from '../use-view-tabs.js';
import type { PanelViewApply } from '../use-view-tabs.js';
import { NO_LINES, linesStatus } from '../view-lines.js';
import { visibleColumnsFor } from '../view-tabs-model.js';
import { ActiveViewStatus } from './active-view-status.js';
import { AddColumnForm } from './add-column-form.js';
import { BulkRowActions } from './bulk-row-actions.js';
import { CellSaveFailures } from './cell-save-failures.js';
import { ColumnDialogs } from './column-dialogs.js';
import type { ColumnDialogState } from './column-dialogs.js';
import type { ColumnMenuActions } from './column-menu.js';
import { CreateDatabaseForm } from './create-database-form.js';
import type { DatabaseParent } from './create-database-form.js';
import { DatabaseBoardSection } from './database-board-section.js';
import { DatabaseFilterControls } from './database-filter-controls.js';
import { DatabaseRows } from './database-rows.js';
import { ExportCsvButton } from './export-csv-button.js';
import { FormulaPreview } from './formula-preview.js';
import { MoreFiltersAndSorts } from './more-filters-and-sorts.js';
import { selectElement } from './panel-select.js';
import type { SelectOptionPair } from './panel-select.js';
import { RenameDatabaseForm } from './rename-database-form.js';
import { RowCountStatus } from './row-count-status.js';
import { RowPageHead } from './row-page-head.js';
import { ViewLayoutIssueNotice, ViewTabsBar } from './view-tabs.js';
import { ViewTabDialogs } from './view-tab-dialogs.js';
import { replaceDbUrlParam } from '../panel-url.js';

export { boardCandidatesFor } from '../board-model.js';
export type { GroupCandidate } from '../board-model.js';

type Props = {
  readonly workspaceId: string;
  readonly subject: string;
  /** A database chosen outside the panel. `''` asks for the form of a new one, maybe in a page. */
  readonly openRequest?: { readonly dataSourceId: string; readonly parent?: DatabaseParent };
  readonly rowHost?: RowHost;
  readonly pageKey: string;
};
type FilterState = Required<RowFilterParams>;
type OptionPair = readonly [string, string];
type ViewMode = 'table' | 'board';
type UpdateDatabase = (database: DatabaseItemDto) => DatabaseItemDto;
type RowsLoadResult =
  | { readonly status: 'loaded'; readonly rows: readonly DatabaseRowDto[] }
  | { readonly status: 'superseded' }
  | { readonly status: 'failed'; readonly message: string };
type RowsLoadOptions = {
  readonly keepRowsOnError?: boolean;
  readonly rowCount?: number;
  /** For a reload that the user did not ask for: other errors stay, and the answer may be dropped. */
  readonly isWanted?: () => boolean;
};
const INIT_FILTER = { filterProp: '', op: 'eq', value: '', sortProp: '', order: 'asc' as const };
const pairOf = (vals: readonly string[]): OptionPair[] => vals.map((v) => [v, v] as const);
const ORDER_OPTIONS = pairOf(['asc', 'desc']);

export function DatabasePanel({
  workspaceId,
  subject,
  openRequest,
  rowHost,
  pageKey,
}: Props): ReactElement {
  const api = useMemo(() => createDatabaseClient({ workspaceId, subject }), [workspaceId, subject]);
  const identity = JSON.stringify([workspaceId, subject]);
  const [databasesState, setDatabasesState] = useState<{
    readonly scope: string;
    readonly items: readonly DatabaseItemDto[];
  }>({ scope: identity, items: [] });
  const [selectedDsState, setSelectedDsState] = useState<{
    readonly scope: string;
    readonly dsId: string;
  }>({ scope: identity, dsId: '' });
  const databases = databasesState.scope === identity ? databasesState.items : [];
  const selectedDs = selectedDsState.scope === identity ? selectedDsState.dsId : '';
  const scopeKey = JSON.stringify([subject, workspaceId, selectedDs]);
  const setDatabases = (items: readonly DatabaseItemDto[]): void => {
    setDatabasesState({ scope: identity, items });
  };
  const updateDatabase = (dsId: string, update: UpdateDatabase): void => {
    setDatabasesState((st) =>
      st.scope === identity
        ? { ...st, items: st.items.map((d) => (d.dataSourceId === dsId ? update(d) : d)) }
        : st,
    );
  };
  const setSelectedDs = (dsId: string): void => {
    setSelectedDsState({ scope: identity, dsId });
  };
  const [loadedRows, setRows] = useState<readonly DatabaseRowDto[]>([]);
  const [paging, setPaging] = useState(() => firstRowsPaging(0));
  const [selection, setSelection] = useState(NO_SELECTION);
  const [bulkRunning, setBulkRunning] = useState(false);
  const [countedSource, setCountedSource] = useState<RowsSource | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [listDatabasesPending, setListDatabasesPending] = useState(true);
  const [rowPending, setRowPending] = useState(false);
  const [filter, setFilter] = useState<FilterState>(INIT_FILTER);
  const [lines, setLines] = useState(NO_LINES);
  const [boardRefreshSeq, setBoardRefreshSeq] = useState(0);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const [addingScopes, setAddingScopes] = useState<ReadonlySet<string>>(new Set());
  const [newParent, setNewParent] = useState<DatabaseParent | null>(null);
  const [sideRowId, setSideRowId] = useState<string | null>(null);
  const [columnDialog, setColumnDialog] = useState<{
    readonly scope: string;
    readonly dialog: ColumnDialogState;
  } | null>(null);
  const [formulaPreviewState, setFormulaPreviewState] = useState<{
    readonly scope: string;
    readonly dataSourceId: string;
    readonly columnName: string;
  } | null>(null);
  const mountedRef = useRef(true);
  const rowsSourceRef = useRef<RowsSource>({});
  const rowsSeqRef = useRef(0);
  const errorSeqRef = useRef(0);
  const loadErrorRef = useRef<string | null>(null);
  const addErrorRef = useRef<string | null>(null);
  const viewRef = useRef({
    dsId: '',
    request: { ok: true, params: INIT_FILTER } as FilterRequest,
  });
  const scopeRef = useRef(scopeKey);
  const scopeEpochRef = useRef(0);
  const lastScopeKeyRef = useRef(scopeKey);
  const databasesRef = useRef(databases);
  databasesRef.current = databases;
  const selectedDsRef = useRef(selectedDs);
  selectedDsRef.current = selectedDs;
  const updateDatabaseRef = useRef(updateDatabase);
  updateDatabaseRef.current = updateDatabase;
  const saves = useDatabaseCellSaves({
    api,
    databasesRef,
    updateDatabaseRef,
    onColorError: (dsId, message) => {
      if (!mountedRef.current || selectedDsRef.current !== dsId) return;
      errorSeqRef.current += 1;
      setError(message);
    },
  });
  const savesState = useSyncExternalStore(saves.subscribe, saves.getState, saves.getState);
  const rows = useMemo(
    () => showNewerValues(loadedRows, savesState.values),
    [loadedRows, savesState.values],
  );
  if (lastScopeKeyRef.current !== scopeKey) {
    lastScopeKeyRef.current = scopeKey;
    scopeEpochRef.current += 1;
  }
  scopeRef.current = scopeKey;
  useEffect(() => {
    setColumnDialog(null);
    setSideRowId(null);
  }, [scopeKey]);
  useLayoutEffect(() => {
    const lost = (): void => databaseChanges.lose({ workspaceId, subject });
    return () => saves.close(lost);
  }, [saves, workspaceId, subject]);
  const activeView = paging.view;
  const showFirstRows = (page: DatabaseRowsPage, source: RowsSource = {}): void => {
    rowsSourceRef.current = source;
    setRows(page.rows);
    setSelection((prev) => keepLoadedRows(prev, page.rows));
    setPaging(firstPagePaging(page, source));
    setCountedSource(page === NO_ROWS ? null : { ...source });
    setReloadError(null);
  };
  const runListRows = async (
    dataSourceId: string,
    source: RowsSource = {},
    options?: RowsLoadOptions,
  ): Promise<RowsLoadResult> => {
    const seq = ++rowsSeqRef.current;
    const errSeq = ++errorSeqRef.current;
    const viewChanged = source.view?.id !== rowsSourceRef.current.view?.id;
    if (!isSameSource(source, rowsSourceRef.current)) setSelection(NO_SELECTION);
    rowsSourceRef.current = source;
    if (viewChanged) showFirstRows(NO_ROWS, source);
    setPaging(startRowsRequest);
    const isWanted = options?.isWanted;
    if (isWanted === undefined) setError(null);
    const finishLoad = await saves.startLoadAfterSaves(dataSourceId);
    if (!mountedRef.current || seq !== rowsSeqRef.current) return { status: 'superseded' };
    try {
      const loaded = await loadRowsUpTo(api, dataSourceId, source, options?.rowCount ?? 0);
      if (!mountedRef.current || seq !== rowsSeqRef.current) return { status: 'superseded' };
      if (isWanted?.() === false) {
        setPaging((prev) => failRowsRequest(prev, null));
        return { status: 'superseded' };
      }
      finishLoad();
      const keepsOrder = isWanted !== undefined && !hasSort(rowsSourceRef.current);
      const shownRows = keepsOrder ? keepRowOrder(loaded.rows, loadedRows) : loaded.rows;
      showFirstRows({ ...loaded, rows: shownRows }, rowsSourceRef.current);
      if (errSeq === errorSeqRef.current) {
        const shown = loadErrorRef.current;
        setError((prev) => (isWanted === undefined || prev === shown ? null : prev));
      }
      return { status: 'loaded', rows: loaded.rows };
    } catch (err) {
      if (!mountedRef.current || seq !== rowsSeqRef.current) return { status: 'superseded' };
      const current = rowsSourceRef.current;
      if (options?.keepRowsOnError === true && !isViewRefused(current, err)) {
        setPaging((prev) => failRowsRequest(prev, null));
        setCountedSource(null);
      } else showFirstRows(NO_ROWS, current);
      const message = rowsErrorMessage(current, err);
      loadErrorRef.current = message;
      if (errSeq === errorSeqRef.current) setError(message);
      return { status: 'failed', message };
    }
  };
  const applyColumnChange = (change: ColumnChange): void => {
    const source = rowsSourceRef.current;
    rowsSourceRef.current = changeRowsSource(source, change);
    setPaging((prev) => changeRowsSource(prev, change));
    // After a deletion the count waits for the rows, because their filter may be gone.
    setCountedSource((prev) =>
      prev === null || change.to === null ? null : changeRowsSource(prev, change),
    );
    setRows((prev) => changeRows(prev, change));
    saves.changeColumn(selectedDs, change);
    setFilter((prev) => changeFilter(prev, change));
    setLines((prev) => changeLines(prev, source, change));
    setBoardRefreshSeq((n) => n + 1);
  };
  const applyOptionChange = (change: OptionChange, applyRows: boolean): void => {
    const source = rowsSourceRef.current;
    rowsSourceRef.current = changeOptionRowsSource(source, change);
    setPaging((prev) => changeOptionRowsSource(prev, change));
    setCountedSource((prev) => (prev === null ? null : changeOptionRowsSource(prev, change)));
    if (applyRows) setRows((prev) => changeOptionRows(prev, change));
    saves.changeOptions(selectedDs, change);
    setFilter((prev) => changeOptionControls(prev, change));
    setLines((prev) => changeOptionLines(prev, change));
    setBoardRefreshSeq((n) => n + 1);
  };
  const columnEdit = useColumnChange({
    client: api,
    dataSourceId: selectedDs,
    scopeKey,
    mountedRef,
    scopeRef,
    scopeEpochRef,
    updateDatabase,
    beforeChange: () => saves.whenIdle(),
    onApply: applyColumnChange,
    onApplyConfig: applyOptionChange,
    reloadRows: async (dsId) => {
      const result = await runListRows(dsId, rowsSourceRef.current, { keepRowsOnError: true });
      return result.status === 'failed' ? result.message : null;
    },
  });
  const locked = columnEdit.changing;
  const loadMoreRows = async (): Promise<void> => {
    if (paging.busy || paging.nextOffset === null || selectedDs === '') return;
    const seq = rowsSeqRef.current;
    setPaging(startRowsRequest);
    try {
      const page = await loadRowsPage(api, selectedDs, paging, {
        limit: ROWS_PAGE_SIZE,
        offset: paging.nextOffset,
      });
      if (seq !== rowsSeqRef.current) return;
      setRows((prev) => appendNewRows(prev, page.rows));
      setPaging((prev) => finishRowsPage(prev, page));
    } catch (err) {
      if (seq !== rowsSeqRef.current) return;
      const current = rowsSourceRef.current;
      if (isViewRefused(current, err)) {
        showFirstRows(NO_ROWS, current);
        showTableError(rowsErrorMessage(current, err));
      } else setPaging((prev) => failRowsRequest(prev, formatRequestError(err)));
    }
  };
  useEffect(() => {
    let cancelled = false;
    mountedRef.current = true;
    setListDatabasesPending(true);
    setError(null);
    showFirstRows(NO_ROWS);
    const load = async (): Promise<void> => {
      try {
        const dbs = await api.listDatabases();
        if (cancelled) return;
        setDatabases(dbs);
        const search = typeof window === 'undefined' ? '' : window.location.search;
        const match = dbs.find((d) => d.dataSourceId === new URLSearchParams(search).get('db'));
        if (match === undefined) return;
        setSelectedDs(match.dataSourceId);
        await runListRows(match.dataSourceId);
      } catch (err) {
        if (!cancelled) {
          setDatabases([]);
          setError(formatRequestError(err));
        }
      } finally {
        if (!cancelled) setListDatabasesPending(false);
      }
    };
    void load();
    return () => {
      cancelled = true;
      mountedRef.current = false;
      rowsSeqRef.current += 1;
    };
  }, [api]);
  useEffect(() => {
    return databaseChanges.subscribeListRefresh((scope) => {
      if (scope.workspaceId !== workspaceId || scope.subject !== subject) return;
      void api.listDatabases().then(
        (dbs) => {
          if (mountedRef.current && scopeRef.current === scopeKey) setDatabases(dbs);
        },
        () => undefined,
      );
    });
  }, [api, workspaceId, subject, scopeKey]);
  const resetViewControls = (): void => {
    setFilter(INIT_FILTER);
    setLines(NO_LINES);
  };
  const selDb = databases.find((d) => d.dataSourceId === selectedDs);
  const orderedProps = useMemo(
    () => [...(selDb?.properties ?? [])].sort((a, b) => a.position - b.position),
    [selDb],
  );
  const move = useColumnMove({
    client: api,
    dataSourceId: selectedDs,
    scopeKey,
    columns: orderedProps,
    disabled: locked || addingScopes.has(scopeKey),
    mountedRef,
    scopeRef,
    updateDatabase,
    onMoved: () => setCountedSource((prev) => (prev === null ? null : { ...prev })),
  });
  const rowPage = rowHost?.page ?? null;
  const pageColumns = useMemo(
    () => databases.find((d) => d.dataSourceId === rowPage?.dataSourceId)?.properties ?? [],
    [databasesState, rowPage?.dataSourceId],
  );
  const mutationBusy = locked || bulkRunning;
  const filterType = orderedProps.find((p) => p.name === filter.filterProp)?.type ?? 'text';
  const filterOpOptions = filterOperatorsFor(filterType).map(
    (op) => [op, filterOperatorLabel(op)] as const,
  );
  const filterRequest = filterRequestFor(orderedProps, filter);
  const linesState = linesStatus(lines, orderedProps, paging);
  useEffect(() => {
    viewRef.current = { dsId: selectedDs, request: filterRequest };
  });
  const selectDb = (nextDataSourceId: string): void => {
    setError(null);
    errorSeqRef.current += 1;
    viewRef.current = { dsId: nextDataSourceId, request: { ok: true, params: INIT_FILTER } };
    setSelectedDs(nextDataSourceId);
    setNewParent(null);
    replaceDbUrlParam(nextDataSourceId);
    resetViewControls();
    showFirstRows(NO_ROWS);
    if (nextDataSourceId === '') {
      rowsSeqRef.current += 1;
      return;
    }
    void runListRows(nextDataSourceId);
  };
  useEffect(() => {
    if (openRequest === undefined) return;
    // Only the table view has the form for a new database.
    if (openRequest.dataSourceId === '') setViewMode('table');
    if (openRequest.dataSourceId !== selectedDs) selectDb(openRequest.dataSourceId);
    setNewParent(openRequest.dataSourceId === '' ? (openRequest.parent ?? null) : null);
  }, [openRequest]);
  const changeFilterProp = (filterProp: string): void => {
    const type = orderedProps.find((p) => p.name === filterProp)?.type ?? 'text';
    setFilter({ ...filter, filterProp, op: keepOrFirstOperator(type, filter.op) });
  };
  const startAddingRow = (): ((row: DatabaseRowDto) => boolean) => {
    const source = rowsSourceRef.current;
    const loadSeq = rowsSeqRef.current;
    const oldError = addErrorRef.current;
    setError((prev) => (prev === oldError ? null : prev));
    return (row) => {
      if (rowsSourceRef.current !== source || rowsSeqRef.current !== loadSeq) return false;
      setRows((prev) => appendNewRows(prev, [row]));
      return true;
    };
  };
  const showAddError = (message: string): void => {
    addErrorRef.current = message;
    showTableError(message);
  };
  const reloadAfterEdit = async (isWanted: () => boolean): Promise<RowsReload> => {
    setBoardRefreshSeq((n) => n + 1);
    const result = await runListRows(selectedDs, rowsSourceRef.current, {
      keepRowsOnError: true,
      rowCount: paging.nextOffset ?? rows.length,
      isWanted,
    });
    if (result.status === 'failed') {
      setReloadError(`Row saved, but the table could not be reloaded: ${result.message}`);
    }
    return result;
  };
  const reloadAfterDelete = async (): Promise<void> => {
    const result = await runListRows(selectedDs, rowsSourceRef.current, { keepRowsOnError: true });
    if (result.status !== 'failed') return;
    setReloadError(`Row deleted, but the table could not be reloaded: ${result.message}`);
  };
  const reloadChangedRows = async (): Promise<string | null> => {
    setBoardRefreshSeq((n) => n + 1);
    const options = { keepRowsOnError: true, rowCount: rows.length };
    const result = await runListRows(selectedDs, rowsSourceRef.current, options);
    return result.status === 'failed' ? result.message : null;
  };
  const reloadRowsAfterAddColumn = async (dsId: string): Promise<string | null> => {
    const scope = scopeKey;
    const seq = ++rowsSeqRef.current;
    setPaging(startRowsRequest);
    const source = rowsSourceRef.current;
    try {
      const loaded = await loadFirstRows(api, dsId, source);
      if (!mountedRef.current || scopeRef.current !== scope) return null;
      if (seq === rowsSeqRef.current) showFirstRows(loaded, rowsSourceRef.current);
      return null;
    } catch (err) {
      if (!mountedRef.current || scopeRef.current !== scope) return null;
      if (seq === rowsSeqRef.current) {
        if (isViewRefused(source, err)) showFirstRows(NO_ROWS, rowsSourceRef.current);
        else setPaging((prev) => failRowsRequest(prev, null));
      }
      return rowsErrorMessage(source, err);
    }
  };
  const columnBusy = addingScopes.has(scopeKey) || move.moving || locked;
  const renameDatabase = useRenameDatabase(api, updateDatabase);
  const withEmpty = (text: string, rest: OptionPair[]): OptionPair[] => [['', text], ...rest];
  const dbOptions: readonly SelectOptionPair[] = [
    ['', 'Select a database'],
    ...databases.map(({ dataSourceId, title, parentId }): SelectOptionPair =>
      parentId === undefined
        ? [dataSourceId, title]
        : [dataSourceId, title, { 'data-parent-id': parentId }],
    ),
  ];
  const viewOptions = usePanelViewOptions(orderedProps);
  const filterPropOptions = withEmpty('No filter', pairOf([...viewOptions.filterOps.keys()]));
  const sortPropOptions = withEmpty('No sort', pairOf(viewOptions.sortProps));
  const rowsBusy = paging.busy || rowPending || mutationBusy || columnBusy;
  const dialogBusy = columnEdit.changing || rowsBusy || columnEdit.othersRunning;
  const columnDialogValue = columnDialog?.scope === scopeKey ? columnDialog.dialog : null;
  const showTableError = (message: string): void => {
    errorSeqRef.current += 1;
    setError(message);
  };
  const applyFilterSort = (): void => {
    if (selectedDs === '') return;
    if (filterRequest.ok) void runListRows(selectedDs, { params: filterRequest.params });
    else showTableError(filterRequest.message);
  };
  const applyLines = (query: DatabaseViewConfigDto): void => {
    setFilter(INIT_FILTER);
    const empty = query.filters.length + query.sorts.length === 0;
    void runListRows(selectedDs, empty ? {} : { query });
  };
  const clearView = (): void => {
    viewTabs.openPlainTable();
  };
  const handleViewChange = (viewId: string, changed: DatabaseViewDto | null): void => {
    const current = rowsSourceRef.current.view;
    if (!mountedRef.current || scopeRef.current !== scopeKey || current?.id !== viewId) return;
    if (changed === null) return clearView();
    const view = { ...current, name: changed.name };
    rowsSourceRef.current = { view };
    setPaging((prev) => ({ ...prev, view }));
  };
  const patchFilter = (patch: Partial<FilterState>): void => setFilter((s) => ({ ...s, ...patch }));
  const setFilterOp = (op: string): void => patchFilter({ op });
  const setFilterValue = (value: string): void => patchFilter({ value });
  const setFilterSortProp = (sortProp: string): void => patchFilter({ sortProp });
  const setOrder = (o: string): void => patchFilter({ order: o === 'desc' ? 'desc' : 'asc' });
  const controlsDisabled = activeView !== undefined || paging.query !== undefined;
  const controlsError =
    linesState.config !== null || filterRequest.ok ? linesState.error : filterRequest.message;
  const listDatabasesLoading = listDatabasesPending || databasesState.scope !== identity;
  const selectedFilterColumn = orderedProps.find((property) => property.name === filter.filterProp);
  const { boardSource, boardSourceKey, setBoardSource } = useBoardSource(scopeKey);
  const handleApplyToPanel = (apply: PanelViewApply) => {
    setFilter(apply.filter);
    setLines(apply.lines);
    setBoardSource(apply.source, scopeKey);
    if (apply.mode === 'load') return void runListRows(selectedDs, apply.source);
    rowsSeqRef.current += 1;
    if (apply.mode === 'clear') showFirstRows(NO_ROWS);
    else setPaging((prev) => ({ ...prev, busy: false }));
    setError(null);
  };
  const viewTabs = useViewTabs({
    client: api,
    workspaceId,
    dataSourceId: selectedDs,
    scopeKey,
    columns: orderedProps,
    viewOptions,
    locked,
    columnChange: columnEdit.lastChange,
    optionChange: columnEdit.lastOptionChange,
    controls: filterRequest.ok ? filterRequest.params : filter,
    lines,
    linesConfig: linesState.config,
    controlsError,
    pagingView: activeView,
    getSource: () => (viewMode === 'board' ? boardSource : rowsSourceRef.current),
    onRunningChange: columnEdit.setViewsRunning,
    onApplyToPanel: handleApplyToPanel,
    onViewChange: handleViewChange,
  });
  const statusView =
    activeView ??
    (viewTabs.activeView !== undefined &&
    hasRelativeDateFilter(viewTabs.activeView.config, orderedProps)
      ? viewTabs.activeView
      : undefined);
  const sortColumn = (name: string, order: 'asc' | 'desc'): void => {
    if (selectedDs === '' || controlsDisabled) return;
    const next = { ...filter, sortProp: name, order };
    setFilter(next);
    const request = filterRequestFor(orderedProps, next);
    if (request.ok) void runListRows(selectedDs, { params: request.params });
    else showTableError(request.message);
  };
  const filterColumn = (name: string): void => {
    if (selectedDs === '' || controlsDisabled) return;
    const type = orderedProps.find((property) => property.name === name)?.type ?? 'text';
    setFilter({ ...filter, filterProp: name, op: keepOrFirstOperator(type, filter.op) });
    if (typeof window !== 'undefined') {
      window.requestAnimationFrame(() => {
        const input = document.getElementById('filter-value');
        if (input instanceof HTMLElement) input.focus();
      });
    }
  };
  const openColumnDialog = (kind: ColumnDialogState['kind'], columnName: string): void => {
    columnEdit.clearError();
    setColumnDialog({ scope: scopeKey, dialog: { kind, columnName } });
  };
  const showFormulaPreview = (columnName: string): void => {
    if (!mountedRef.current || scopeRef.current !== scopeKey) return;
    setFormulaPreviewState({ scope: scopeKey, dataSourceId: selectedDs, columnName });
  };
  const formulaPreview = useMemo(() => {
    if (
      formulaPreviewState === null ||
      formulaPreviewState.scope !== scopeKey ||
      formulaPreviewState.dataSourceId !== selectedDs
    ) {
      return null;
    }
    if (!orderedProps.some((column) => column.name === formulaPreviewState.columnName)) {
      return null;
    }
    return buildFormulaPreview(rows, orderedProps, formulaPreviewState.columnName);
  }, [formulaPreviewState, scopeKey, selectedDs, orderedProps, rows]);
  const columnMenu: ColumnMenuActions = {
    controlsDisabled,
    onRename: (name) => openColumnDialog('rename', name),
    onSettings: (name) => openColumnDialog('settings', name),
    onSort: sortColumn,
    onFilter: filterColumn,
    onHide: (name) => viewTabs.setColumnHidden(name, true),
    onMove: (name, direction) => move.moveColumn(name, direction),
    onDelete: (name) => openColumnDialog('delete', name),
  };
  const setViewMode = (mode: ViewMode) => {
    if (mode === 'table') viewTabs.resetToPlainLayout();
  };
  const layoutType = viewTabs.layout.type;
  const layoutIssue = viewTabs.layoutIssue;
  const showTable = layoutType === 'table' && layoutIssue === null;
  const showBoard = layoutType === 'board' && layoutIssue === null;
  const viewMode = showTable ? 'table' : showBoard ? 'board' : 'list';
  const listColumns =
    layoutType === 'list' && layoutIssue === null
      ? visibleColumnsFor(orderedProps, viewTabs.layout.hidden)
      : undefined;
  const openRelated = useOpenRelatedRow({
    client: api,
    host: rowHost,
    isCurrent: () => mountedRef.current && scopeRef.current === scopeKey,
    navigation: {
      scopeKey,
      tabId: viewTabs.activeTabId,
      layout: viewTabs.layout,
      layoutType: viewTabs.layout.type,
      viewId: activeView?.id ?? '',
      viewMode,
      rowPageId: rowHost?.page?.row.pageId ?? '',
      pageKey,
      filter,
      lines,
      sourceKey: rowsSourceKey(rowsSourceRef.current),
      paging,
      sideRowId,
      rowCount: rows.length,
    },
  });
  return (
    <section aria-label="Databases">
      {error !== null ? (
        <div role="alert" data-testid="db-error">
          {error}
        </div>
      ) : null}
      {columnDialogValue === null && columnEdit.error !== null ? (
        <div role="alert" data-testid="change-column-error">
          {columnEdit.error}
        </div>
      ) : null}
      {move.error !== null ? (
        <div role="alert" data-testid="move-column-error">
          {move.error}
        </div>
      ) : null}
      {selectElement('database-select', 'Select database', selectedDs, dbOptions, selectDb)}
      {selDb !== undefined ? (
        <RenameDatabaseForm
          key={scopeKey}
          title={selDb.title}
          onRename={(title) => renameDatabase(selDb.id, title)}
        />
      ) : null}
      {selDb !== undefined ? (
        <ViewTabsBar tabs={viewTabs} columns={orderedProps} locked={locked} />
      ) : null}
      <ViewTabDialogs tabs={viewTabs} />
      <ColumnDialogs
        dialog={columnDialogValue}
        columns={orderedProps}
        rows={rows}
        busy={dialogBusy}
        error={columnEdit.error}
        onClose={() => setColumnDialog(null)}
        onClearError={() => columnEdit.clearError()}
        onRename={(from, to) => columnEdit.changeColumn({ from, to })}
        onDelete={(name) => columnEdit.changeColumn({ from: name, to: null })}
        onSaveConfig={columnEdit.changeConfig}
        onFormulaSaved={showFormulaPreview}
      />
      {selDb !== undefined ? (
        <ExportCsvButton
          key={'export:' + scopeKey}
          title={selDb.title}
          columns={orderedProps.map((p) => p.name)}
          loadPage={(page) => loadRowsPage(api, selDb.dataSourceId, paging, page)}
          visible={viewMode === 'table'}
          locked={locked}
          onRunningChange={columnEdit.setExportRunning}
        />
      ) : null}
      {layoutIssue !== null ? (
        <ViewLayoutIssueNotice reason={layoutIssue} onOpenPlainTable={viewTabs.openPlainTable} />
      ) : null}
      {viewMode === 'board' ? (
        <DatabaseBoardSection
          client={api}
          workspaceId={workspaceId}
          subject={subject}
          dataSourceId={selectedDs}
          scopeKey={scopeKey}
          source={boardSource}
          sourceKey={boardSourceKey}
          refreshSeq={boardRefreshSeq}
          listDatabasesLoading={listDatabasesLoading}
          columns={orderedProps}
          hiddenColumns={viewTabs.layout.hidden}
          layoutGroupBy={viewTabs.layout.groupBy}
          saves={saves}
          savesState={savesState}
          columnChange={columnEdit.lastChange}
          locked={locked}
          rowHost={rowHost}
          onOpenRelatedRow={openRelated}
          startAddingRow={startAddingRow}
          onGroupBy={viewTabs.setGroupBy}
          onRefresh={() => setBoardRefreshSeq((n) => n + 1)}
        />
      ) : null}
      {selectedDs === '' || showTable ? (
        <CreateDatabaseForm
          client={api}
          disabled={listDatabasesPending || columnEdit.changingAny}
          parent={selectedDs === '' ? newParent : null}
          onLeaveParent={() => setNewParent(null)}
          isCurrent={() => mountedRef.current}
          beginErrorScope={() => {
            setError(null);
            return ++errorSeqRef.current;
          }}
          onCreated={async (created, databases) => {
            if (!mountedRef.current) return false;
            setDatabases(databases);
            setSelectedDs(created.dataSourceId);
            setNewParent(null);
            resetViewControls();
            showFirstRows(NO_ROWS);
            replaceDbUrlParam(created.dataSourceId);
            const { status } = await runListRows(created.dataSourceId);
            return mountedRef.current && status === 'loaded';
          }}
          onError={(message, errorSeq) => {
            if (mountedRef.current && errorSeq === errorSeqRef.current) setError(message);
          }}
        />
      ) : null}
      {viewMode === 'table' && selDb !== undefined ? (
        <div>
          {statusView !== undefined ? (
            <ActiveViewStatus
              key={'active:' + scopeKey}
              view={statusView}
              columns={orderedProps}
              busy={locked}
              onClear={clearView}
            />
          ) : null}
          <DatabaseFilterControls
            filter={filter}
            filterPropOptions={filterPropOptions}
            filterOpOptions={filterOpOptions}
            sortPropOptions={sortPropOptions}
            orderOptions={ORDER_OPTIONS}
            filterType={filterType}
            filterColumn={selectedFilterColumn}
            client={api}
            databases={databases}
            controlsDisabled={controlsDisabled}
            locked={locked}
            rowsCount={rows.length}
            hasMore={paging.nextOffset !== null}
            onFilterPropChange={changeFilterProp}
            onFilterOpChange={setFilterOp}
            onFilterValueChange={setFilterValue}
            onSortPropChange={setFilterSortProp}
            onSortOrderChange={setOrder}
            onApply={applyFilterSort}
          />
          <MoreFiltersAndSorts
            key={scopeKey}
            columns={orderedProps}
            lines={lines}
            active={paging.query}
            editable={linesState.editable}
            locked={locked}
            onChange={setLines}
            onApply={applyLines}
            onClear={clearView}
            client={api}
            databases={databases}
          />
          <AddColumnForm
            key={'add:' + scopeKey}
            scopeKey={scopeKey}
            client={api}
            dataSourceId={selDb.dataSourceId}
            columns={orderedProps}
            databases={databases}
            disabled={columnBusy}
            isCurrent={() => mountedRef.current && scopeRef.current === scopeKey}
            onDatabaseUpdated={(dsId, fresh) => updateDatabase(dsId, () => fresh)}
            onReloadRows={reloadRowsAfterAddColumn}
            onPendingChange={(pending) =>
              setAddingScopes((current) => {
                const next = new Set(current);
                if (pending) next.add(scopeKey);
                else next.delete(scopeKey);
                return next;
              })
            }
            onFormulaSaved={showFormulaPreview}
          />
          {formulaPreview === null ? null : (
            <FormulaPreview preview={formulaPreview} onClose={() => setFormulaPreviewState(null)} />
          )}
        </div>
      ) : null}
      {selDb !== undefined ? (
        <DatabaseRows
          key={'rows:' + scopeKey}
          client={api}
          onOpenRelatedRow={openRelated}
          workspaceId={workspaceId}
          subject={subject}
          dataSourceId={selDb.dataSourceId}
          rows={rows}
          columns={orderedProps}
          columnChange={columnEdit.lastChange}
          saves={saves}
          savesState={savesState}
          selection={selection}
          visible={viewMode === 'table'}
          locked={locked}
          bulkRunning={bulkRunning}
          loading={paging.busy}
          headsBusy={columnBusy}
          reloadError={reloadError}
          hiddenColumns={viewTabs.layout.hidden}
          columnWidths={viewTabs.layout.widths}
          onResizeColumn={viewTabs.setColumnWidth}
          listColumns={listColumns}
          hideFailures={viewMode === 'board'}
          onSelect={setSelection}
          columnMenu={columnMenu}
          onRunningChange={setRowPending}
          startAddingRow={startAddingRow}
          onAddError={showAddError}
          reloadAfterEdit={reloadAfterEdit}
          reloadAfterDelete={reloadAfterDelete}
          rowHost={rowHost}
          onSideRowChange={setSideRowId}
        />
      ) : (
        <CellSaveFailures
          failures={savesState.failures}
          canEdit={() => false}
          onEdit={() => {}}
          onDismiss={(id) => saves.dismiss(id)}
        />
      )}
      {rowHost !== undefined && rowPage !== null ? (
        <RowPageHead
          key={rowPage.row.id}
          host={rowHost}
          slot={rowPage.slot}
          client={api}
          dataSourceId={rowPage.dataSourceId}
          opened={rowPage.row}
          rows={rowPage.dataSourceId === selectedDs ? rows : NO_ROWS.rows}
          columns={pageColumns}
          columnChange={columnEdit.lastChange}
          saves={saves}
          savesState={savesState}
          locked={locked || rowPage.isReadOnly}
          onOpenRelatedRow={openRelated}
          onLeave={() => {
            if (!mountedRef.current || rowPage.dataSourceId !== selectedDs) return;
            void reloadAfterEdit(() => true);
          }}
        />
      ) : null}
      {viewMode === 'table' && selDb !== undefined ? (
        <div>
          <RowCountStatus
            key={'count:' + scopeKey}
            client={api}
            dataSourceId={selDb.dataSourceId}
            loaded={rows.length}
            source={countedSource}
          />
          {paging.error !== null ? (
            <div role="alert" data-testid="load-more-error">
              {paging.error}
            </div>
          ) : null}
          {paging.nextOffset !== null ? (
            <button
              type="button"
              disabled={paging.busy || locked || bulkRunning}
              onClick={() => void loadMoreRows()}
            >
              Load more rows
            </button>
          ) : null}
        </div>
      ) : null}
      {selDb !== undefined ? (
        <BulkRowActions
          key={'bulk:' + scopeKey}
          client={api}
          workspaceId={workspaceId}
          subject={subject}
          dataSourceId={selDb.dataSourceId}
          columns={orderedProps}
          rows={rows}
          selection={selection}
          visible={viewMode === 'table'}
          busy={rowsBusy}
          onSelect={setSelection}
          onRunningChange={setBulkRunning}
          beforeChange={() => saves.whenIdle()}
          reloadRows={reloadChangedRows}
        />
      ) : null}
    </section>
  );
}
