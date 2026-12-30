import {
  createElement as h,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { FormEvent, ReactElement } from 'react';
import { filterRequestFor, isViewRefused, planView, rowsErrorMessage } from '../active-view.js';
import type { FilterRequest } from '../active-view.js';
import { ADD_COLUMN_TYPES, validateNewColumnDraft } from '../add-column-model.js';
import { formatRequestError } from '../api.js';
import { CellSaves, showNewerValues } from '../cell-saves.js';
import { changeFilter, changeLines, changeRows, changeRowsSource } from '../column-edit.js';
import type { ColumnChange } from '../column-edit.js';
import { moveColumnName, requestColumnOrder } from '../column-order.js';
import type { ColumnMoveDirection } from '../column-order.js';
import { NO_SELECTION, keepLoadedRows } from '../bulk-rows.js';
import { databaseChanges } from '../database-changes.js';
import { buildCreateDatabaseInput, createDatabaseClient } from '../database-client.js';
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
  operatorNeedsValue,
} from '../filter-operators.js';
import { groupRowsForBoard, pickBoardGroupProperty } from '../board-model.js';
import type { BoardRowLike } from '../board-model.js';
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
} from '../rows-source.js';
import type { RowsSource } from '../rows-source.js';
import type { RowsReload } from '../use-cell-edits.js';
import { useColumnChange } from '../use-column-change.js';
import { NO_LINES, linesStatus, sortLineColumns, viewConfigToLines } from '../view-lines.js';
import { ActiveViewStatus } from './active-view-status.js';
import { BulkRowActions } from './bulk-row-actions.js';
import { ChangeColumnForm } from './change-column-form.js';
import { CellSaveFailures } from './cell-save-failures.js';
import { DatabaseRows } from './database-rows.js';
import { ExportCsvButton } from './export-csv-button.js';
import { FilterValueInput } from './filter-value-input.js';
import { MoreFiltersAndSorts } from './more-filters-and-sorts.js';
import { RenameDatabaseForm } from './rename-database-form.js';
import { RowCountStatus } from './row-count-status.js';
import { SavedViews } from './saved-views.js';

type Props = {
  readonly workspaceId: string;
  readonly subject: string;
  /** A database chosen outside the panel. `''` asks for the form of a new one. */
  readonly openRequest?: { readonly dataSourceId: string };
};
type FilterState = Required<RowFilterParams>;
type OptionPair = readonly [string, string];
type ViewMode = 'table' | 'board';
type UpdateDatabase = (database: DatabaseItemDto) => DatabaseItemDto;
type BoardStatus = 'loading' | 'ready' | 'error';
export type GroupCandidate = { readonly name: string; readonly type: string };
type BoardData = {
  readonly scope: string;
  readonly rows: readonly DatabaseRowDto[];
  readonly status: BoardStatus;
  readonly error: string | null;
};
type ScopedErrorState = {
  readonly key: string;
  readonly message: string;
};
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
const INIT_COLUMN = { key: '', name: '', type: 'text', error: null as string | null };
const BOARD_CANDIDATE_TYPES: ReadonlySet<string> = new Set(['select', 'status', 'text', 'title']);
const pairOf = (vals: readonly string[]): OptionPair[] => vals.map((v) => [v, v] as const);
const ORDER_OPTIONS = pairOf(['asc', 'desc']);

type SelectArgs = [string, string, string, OptionPair[], (v: string) => void, boolean?];
function selectElement(
  ...[id, label, value, options, onChange, disabled = false]: SelectArgs
): ReactElement {
  return (
    <select
      key={id}
      aria-label={label}
      id={id}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
    >
      {options.map(([v, l]) => h('option', { key: v, value: v }, l))}
    </select>
  );
}

export function boardCandidatesFor(
  props: readonly { readonly name: string; readonly type: string }[],
  boardRows: readonly BoardRowLike[],
): GroupCandidate[] {
  const out: GroupCandidate[] = [];
  const known = new Set<string>();
  for (const p of props) {
    if (known.has(p.name)) continue;
    known.add(p.name);
    if (BOARD_CANDIDATE_TYPES.has(p.type)) {
      out.push({ name: p.name, type: p.type });
    }
  }
  for (const row of boardRows) {
    for (const key of Object.keys(row.values)) {
      if (known.has(key)) continue;
      known.add(key);
      out.push({ name: key, type: 'text' });
    }
  }
  return out;
}

function boardCardTitle(row: BoardRowLike, titleProp: string | undefined): string {
  if (titleProp === undefined) return '';
  return String(row.values[titleProp] ?? '');
}

function replaceDbUrlParam(dsId: string): void {
  if (typeof window === 'undefined') return;
  const url = new URL(window.location.href);
  if (dsId === '') url.searchParams.delete('db');
  else url.searchParams.set('db', dsId);
  window.history.replaceState(null, '', url.toString());
}

export function DatabasePanel({ workspaceId, subject, openRequest }: Props): ReactElement {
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
  const saves = useMemo(
    () => new CellSaves((dsId, rowId, values) => api.updateRow(dsId, rowId, values)),
    [api],
  );
  const savesState = useSyncExternalStore(saves.subscribe, saves.getState, saves.getState);
  const [loadedRows, setRows] = useState<readonly DatabaseRowDto[]>([]);
  const rows = useMemo(
    () => showNewerValues(loadedRows, savesState.values),
    [loadedRows, savesState.values],
  );
  const [paging, setPaging] = useState(() => firstRowsPaging(0));
  const [selection, setSelection] = useState(NO_SELECTION);
  const [bulkRunning, setBulkRunning] = useState(false);
  const [countedSource, setCountedSource] = useState<RowsSource | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [listDatabasesPending, setListDatabasesPending] = useState(true);
  const [createPending, setCreatePending] = useState(false);
  const [rowPending, setRowPending] = useState(false);
  const [dbTitle, setDbTitle] = useState('');
  const [textPropName, setTextPropName] = useState('');
  const [numberPropName, setNumberPropName] = useState('');
  const [checkboxPropName, setCheckboxPropName] = useState('');
  const [filter, setFilter] = useState<FilterState>(INIT_FILTER);
  const [lines, setLines] = useState(NO_LINES);
  const [viewMode, setViewMode] = useState<ViewMode>('table');
  const [groupProp, setGroupProp] = useState('');
  const [boardData, setBoardData] = useState<BoardData>({
    scope: '',
    rows: [],
    status: 'ready',
    error: null,
  });
  const [boardRefreshSeq, setBoardRefreshSeq] = useState(0);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const [columnDraft, setColumnDraft] = useState(INIT_COLUMN);
  const [pendingColumnScopes, setPendingColumnScopes] = useState<ReadonlySet<string>>(new Set());
  const [movingScopes, setMovingScopes] = useState<ReadonlySet<string>>(new Set());
  const [moveErrorState, setMoveErrorState] = useState<ScopedErrorState | null>(null);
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
  const renameQueueRef = useRef(new Map<string, Promise<DatabaseItemDto>>());
  if (lastScopeKeyRef.current !== scopeKey) {
    lastScopeKeyRef.current = scopeKey;
    scopeEpochRef.current += 1;
  }
  scopeRef.current = scopeKey;
  useEffect(() => {
    setMoveErrorState(null);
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
    const finishLoad = saves.startLoad(dataSourceId);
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
    setGroupProp((prev) => (prev === change.from ? (change.to ?? '') : prev));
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
    if (viewMode !== 'board') return;
    if (selectedDs === '') {
      setBoardData({ scope: scopeKey, rows: [], status: 'ready', error: null });
      return;
    }
    let cancelled = false;
    setBoardData({ scope: scopeKey, rows: [], status: 'loading', error: null });
    const loadBoard = async (): Promise<void> => {
      try {
        const loaded = await api.listRows(selectedDs);
        if (cancelled) return;
        setBoardData({ scope: scopeKey, rows: loaded, status: 'ready', error: null });
      } catch (err) {
        if (cancelled) return;
        setBoardData({
          scope: scopeKey,
          rows: [],
          status: 'error',
          error: formatRequestError(err),
        });
      }
    };
    void loadBoard();
    return () => {
      cancelled = true;
    };
  }, [viewMode, selectedDs, scopeKey, boardRefreshSeq, api]);
  const resetViewControls = (): void => {
    setFilter(INIT_FILTER);
    setLines(NO_LINES);
    setColumnDraft(INIT_COLUMN);
  };
  const selDb = databases.find((d) => d.dataSourceId === selectedDs);
  const orderedProps = useMemo(
    () => [...(selDb?.properties ?? [])].sort((a, b) => a.position - b.position),
    [selDb],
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
  }, [openRequest]);
  const changeFilterProp = (filterProp: string): void => {
    const type = orderedProps.find((p) => p.name === filterProp)?.type ?? 'text';
    setFilter({ ...filter, filterProp, op: keepOrFirstOperator(type, filter.op) });
  };
  const createFields = [
    ['New database title', dbTitle, setDbTitle],
    ['Text property name', textPropName, setTextPropName],
    ['Number property name', numberPropName, setNumberPropName],
    ['Checkbox property name', checkboxPropName, setCheckboxPropName],
  ] as const;
  const handleCreateDatabase = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (createPending) return;
    setError(null);
    const errSeq = ++errorSeqRef.current;
    setCreatePending(true);
    const names = { text: textPropName, number: numberPropName, checkbox: checkboxPropName };
    try {
      const created = await api.createDatabase(buildCreateDatabaseInput(dbTitle, names));
      if (!mountedRef.current) return;
      const dbs = await api.listDatabases();
      if (!mountedRef.current) return;
      setDatabases(dbs);
      setSelectedDs(created.dataSourceId);
      resetViewControls();
      showFirstRows(NO_ROWS);
      replaceDbUrlParam(created.dataSourceId);
      const { status } = await runListRows(created.dataSourceId);
      if (mountedRef.current && status === 'loaded') for (const f of createFields) f[2]('');
    } catch (err) {
      if (mountedRef.current && errSeq === errorSeqRef.current) setError(formatRequestError(err));
    } finally {
      if (mountedRef.current) setCreatePending(false);
    }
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
  const columnForm = columnDraft.key === scopeKey ? columnDraft : INIT_COLUMN;
  const columnMoving = movingScopes.has(scopeKey);
  const columnBusy = pendingColumnScopes.has(scopeKey) || columnMoving || locked;
  const moveError = moveErrorState?.key === scopeKey ? moveErrorState.message : null;
  const hasTitleColumn = orderedProps.some((p) => p.type === 'title');
  const patchColumnDraft = (patch: Partial<typeof INIT_COLUMN>, key = scopeKey): void => {
    setColumnDraft((st) => ({ ...(st.key === key ? st : INIT_COLUMN), ...patch, key }));
  };
  const handleAddColumn = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (selDb === undefined || columnBusy) return;
    const scope = scopeKey;
    const dsId = selDb.dataSourceId;
    const draft = validateNewColumnDraft(
      columnForm.name,
      columnForm.type,
      orderedProps.map((p) => p.name),
      orderedProps.map((p) => p.type),
    );
    patchColumnDraft({ error: draft.ok ? null : draft.message });
    if (!draft.ok) return;
    const stale = (): boolean => !mountedRef.current || scopeRef.current !== scope;
    let added = false;
    let rowsSeq: number | null = null;
    let source: RowsSource = {};
    setPendingColumnScopes((st) => new Set(st).add(scope));
    try {
      await api.addProperty(dsId, { name: draft.name, type: draft.type });
      added = true;
      const fresh = (await api.listDatabases()).find((d) => d.dataSourceId === dsId);
      if (fresh === undefined) throw new Error('Database missing after adding a column');
      updateDatabase(dsId, () => fresh);
      if (stale()) return;
      rowsSeq = ++rowsSeqRef.current;
      setPaging(startRowsRequest);
      source = rowsSourceRef.current;
      const loaded = await loadFirstRows(api, dsId, source);
      if (stale()) return;
      if (rowsSeq === rowsSeqRef.current) showFirstRows(loaded, rowsSourceRef.current);
      patchColumnDraft({ name: '', error: null }, scope);
    } catch (err) {
      if (stale()) return;
      const prefix = added ? 'Column added, but the table could not be reloaded: ' : '';
      patchColumnDraft({ error: prefix + rowsErrorMessage(source, err) }, scope);
      if (rowsSeq !== rowsSeqRef.current) return;
      if (isViewRefused(source, err)) showFirstRows(NO_ROWS, rowsSourceRef.current);
      else setPaging((prev) => failRowsRequest(prev, null));
    } finally {
      setPendingColumnScopes((st) => {
        const next = new Set(st);
        next.delete(scope);
        return next;
      });
    }
  };
  const moveColumn = async (name: string, direction: ColumnMoveDirection): Promise<void> => {
    if (selDb === undefined || columnBusy) return;
    const scope = scopeKey;
    const dsId = selDb.dataSourceId;
    const current = orderedProps.map((p) => p.name);
    const names = moveColumnName(current, name, direction);
    if (names === null) return;
    setMoveErrorState(null);
    setMovingScopes((st) => new Set(st).add(scope));
    try {
      const { properties, error: message } = await requestColumnOrder(api, dsId, names);
      if (!mountedRef.current || scopeRef.current !== scope) return;
      if (properties !== null) {
        updateDatabase(dsId, (d) => ({ ...d, properties }));
        setCountedSource((prev) => (prev === null ? null : { ...prev }));
      }
      if (message !== null) setMoveErrorState({ key: scope, message });
    } finally {
      setMovingScopes((st) => {
        const next = new Set(st);
        next.delete(scope);
        return next;
      });
    }
  };
  const renameDatabase = async (databaseId: string, title: string): Promise<void> => {
    const send = (): Promise<DatabaseItemDto> => api.renameDatabase(databaseId, title);
    const previous = renameQueueRef.current.get(databaseId);
    const request = previous === undefined ? send() : previous.then(send, send);
    renameQueueRef.current.set(databaseId, request);
    const renamed = await request;
    updateDatabase(renamed.dataSourceId, (d) => ({ ...d, title: renamed.title }));
  };
  const withEmpty = (text: string, rest: OptionPair[]): OptionPair[] => [['', text], ...rest];
  const dbOptions = withEmpty(
    'Select a database',
    databases.map((d) => [d.dataSourceId, d.title] as const),
  );
  const viewOptions = useMemo(
    () => ({
      filterOps: new Map(orderedProps.map((p) => [p.name, filterOperatorsFor(p.type)] as const)),
      sortProps: sortLineColumns(orderedProps),
    }),
    [orderedProps],
  );
  const filterPropOptions = withEmpty('No filter', pairOf([...viewOptions.filterOps.keys()]));
  const sortPropOptions = withEmpty('No sort', pairOf(viewOptions.sortProps));
  const busy = createPending || listDatabasesPending || columnEdit.changingAny;
  const rowsBusy = paging.busy || rowPending || mutationBusy || columnBusy;
  const showTableError = (message: string): void => {
    errorSeqRef.current += 1;
    setError(message);
  };
  const applyFilterSort = (): void => {
    if (selectedDs === '') return;
    if (filterRequest.ok) void runListRows(selectedDs, { params: filterRequest.params });
    else showTableError(filterRequest.message);
  };
  const applySavedView = async (view: DatabaseViewDto): Promise<void> => {
    if (view.dataSourceId !== viewRef.current.dsId) return;
    const plan = planView(view.config, viewOptions, orderedProps);
    const opened = viewConfigToLines(view.config, orderedProps);
    setFilter(plan.way === 'controls' ? plan.controls : INIT_FILTER);
    setLines(plan.way === 'server' && opened.ok ? opened.lines : NO_LINES);
    const source = plan.way === 'controls' ? { params: plan.params } : { view };
    await runListRows(view.dataSourceId, source);
  };
  const applyLines = (query: DatabaseViewConfigDto): void => {
    setFilter(INIT_FILTER);
    const empty = query.filters.length + query.sorts.length === 0;
    void runListRows(selectedDs, empty ? {} : { query });
  };
  const clearView = (): void => {
    setLines(NO_LINES);
    applyLines(NO_LINES);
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
  const filterSelects = [
    ['filter-prop', 'Filter property', filter.filterProp, filterPropOptions, changeFilterProp],
    ['filter-op', 'Filter operator', filter.op, filterOpOptions, setFilterOp],
    ['sort-prop', 'Sort property', filter.sortProp, sortPropOptions, setFilterSortProp],
    ['sort-order', 'Sort order', filter.order, ORDER_OPTIONS, setOrder],
  ] as const;
  const listDatabasesLoading = listDatabasesPending || databasesState.scope !== identity;
  const boardScopeMatches = boardData.scope === scopeKey;
  const boardRows = boardScopeMatches ? boardData.rows : [];
  const boardStatus: BoardStatus =
    selectedDs === ''
      ? listDatabasesLoading
        ? 'loading'
        : 'ready'
      : boardScopeMatches
        ? boardData.status
        : 'loading';
  const boardError = boardScopeMatches ? boardData.error : null;
  const boardCandidates = boardCandidatesFor(orderedProps, boardRows);
  const pickedGroupProp = pickBoardGroupProperty(boardCandidates);
  const fallbackGroupProp =
    pickedGroupProp !== '' ? pickedGroupProp : (boardCandidates[0]?.name ?? '');
  const effectiveGroupProp = boardCandidates.some((c) => c.name === groupProp)
    ? groupProp
    : fallbackGroupProp;
  const boardColumns = groupRowsForBoard(boardRows, effectiveGroupProp);
  const boardTitleProp = orderedProps.find((p) => p.type === 'title')?.name;
  const boardStatusText =
    boardStatus === 'loading' ? 'Loading board...' : boardStatus === 'ready' ? 'Ready' : 'Error';
  const boardView = (
    <div data-testid="database-board">
      <label>
        Group by{' '}
        <select
          data-testid="board-group-select"
          aria-label="Board group property"
          value={effectiveGroupProp}
          onChange={(e) => setGroupProp(e.currentTarget.value)}
        >
          {boardCandidates.length > 0 ? (
            boardCandidates.map((p) => (
              <option key={p.name} value={p.name}>
                {p.name}
              </option>
            ))
          ) : (
            <option value="">None (ungrouped)</option>
          )}
        </select>
      </label>
      <button
        type="button"
        data-testid="board-refresh-button"
        onClick={() => setBoardRefreshSeq((n) => n + 1)}
      >
        Refresh board
      </button>
      <div data-testid="board-status" data-state={boardStatus} role="status">
        {boardStatusText}
      </div>
      {boardStatus === 'error' && boardError !== null ? (
        <div role="alert" data-testid="board-error">
          {boardError}
        </div>
      ) : null}
      {boardCandidates.length === 0 ? <p>No text or select property to group by</p> : null}
      <div data-testid="board-total-count">{boardRows.length}</div>
      <div data-testid="board-columns" role="list">
        {boardColumns.map((col) => (
          <section
            key={col.key}
            role="listitem"
            data-testid="board-column"
            data-column-label={col.label}
            aria-label={'Board column ' + col.label}
          >
            <h3>{col.label}</h3>
            <span data-testid="board-column-count">{col.rows.length}</span>
            {col.rows.map((row) => (
              <div key={row.id} data-testid="board-card" data-row-id={row.id}>
                {boardCardTitle(row, boardTitleProp)}
              </div>
            ))}
          </section>
        ))}
      </div>
    </div>
  );
  return (
    <section aria-label="Databases">
      {error !== null ? h('div', { role: 'alert', 'data-testid': 'db-error' }, error) : null}
      {selectElement('database-select', 'Select database', selectedDs, dbOptions, selectDb)}
      {selDb !== undefined ? (
        <RenameDatabaseForm
          key={scopeKey}
          title={selDb.title}
          onRename={(title) => renameDatabase(selDb.id, title)}
        />
      ) : null}
      <div>
        <button
          type="button"
          aria-pressed={viewMode === 'table'}
          onClick={() => setViewMode('table')}
        >
          Table view
        </button>
        <button
          type="button"
          aria-pressed={viewMode === 'board'}
          onClick={() => setViewMode('board')}
        >
          Board view
        </button>
      </div>
      {selDb !== undefined ? (
        <SavedViews
          key={'views:' + scopeKey}
          client={api}
          dataSourceId={selDb.dataSourceId}
          controls={filterRequest.ok ? filterRequest.params : filter}
          controlsError={controlsError}
          lines={linesState.config}
          columns={orderedProps}
          visible={viewMode === 'table'}
          columnChange={columnEdit.lastChange}
          locked={locked}
          onRunningChange={columnEdit.setViewsRunning}
          onApply={applySavedView}
          onViewChange={handleViewChange}
        />
      ) : null}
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
      {selDb !== undefined ? (
        <ChangeColumnForm
          key={'change:' + scopeKey}
          columns={orderedProps}
          busy={busy || rowsBusy || columnEdit.othersRunning}
          visible={viewMode === 'table'}
          onChange={columnEdit.changeColumn}
        />
      ) : null}
      {viewMode === 'board' ? boardView : null}
      {viewMode === 'table' ? (
        <>
          <form aria-label="Create database" onSubmit={(e) => void handleCreateDatabase(e)}>
            {createFields.map(([label, value, setter]) =>
              h('input', {
                key: label,
                'aria-label': label,
                type: 'text',
                value,
                onChange: (e: FormEvent<HTMLInputElement>) => setter(e.currentTarget.value),
              }),
            )}
            {h('button', { type: 'submit', disabled: busy }, 'Create database')}
          </form>
        </>
      ) : null}
      {viewMode === 'table' && selDb !== undefined ? (
        <div>
          {activeView !== undefined ? (
            <ActiveViewStatus
              key={'active:' + scopeKey}
              view={activeView}
              busy={locked}
              onClear={clearView}
            />
          ) : null}
          <div>
            {filterSelects.map(([id, label, value, options, onChange]) =>
              selectElement(id, label, value, options, onChange, controlsDisabled),
            )}
            <FilterValueInput
              id="filter-value"
              type={filterType}
              value={filter.value}
              label="Filter value"
              disabled={controlsDisabled || !operatorNeedsValue(filter.op)}
              onChange={setFilterValue}
            />
            {h(
              'button',
              { type: 'button', disabled: controlsDisabled || locked, onClick: applyFilterSort },
              'Apply filter and sort',
            )}
            <div data-testid="db-rows-count">{rows.length}</div>
            {paging.nextOffset !== null ? (
              <span data-testid="db-rows-more">More rows are available</span>
            ) : null}
          </div>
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
          />
          <form
            aria-label="Add column to database"
            data-testid="add-existing-column-form"
            onSubmit={(e) => void handleAddColumn(e)}
          >
            <input
              aria-label="Existing table new column name"
              data-testid="add-existing-column-name"
              type="text"
              value={columnForm.name}
              onChange={(e) => patchColumnDraft({ name: e.currentTarget.value })}
            />
            <select
              aria-label="Existing table new column type"
              data-testid="add-existing-column-type"
              value={columnForm.type}
              onChange={(e) => patchColumnDraft({ type: e.currentTarget.value })}
            >
              {ADD_COLUMN_TYPES.map((type) => (
                <option key={type} value={type} disabled={type === 'title' && hasTitleColumn}>
                  {type}
                </option>
              ))}
            </select>
            <button type="submit" data-testid="add-existing-column-submit" disabled={columnBusy}>
              Add column to table
            </button>
          </form>
          {columnForm.error !== null ? (
            <div role="alert" data-testid="add-existing-column-error">
              {columnForm.error}
            </div>
          ) : null}
          {moveError !== null ? (
            <div role="alert" data-testid="move-column-error">
              {moveError}
            </div>
          ) : null}
        </div>
      ) : null}
      {selDb !== undefined ? (
        <DatabaseRows
          key={'rows:' + scopeKey}
          client={api}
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
          onSelect={setSelection}
          onMoveColumn={(name, direction) => void moveColumn(name, direction)}
          onRunningChange={setRowPending}
          startAddingRow={startAddingRow}
          onAddError={showAddError}
          reloadAfterEdit={reloadAfterEdit}
          reloadAfterDelete={reloadAfterDelete}
        />
      ) : (
        <CellSaveFailures
          failures={savesState.failures}
          canEdit={() => false}
          onEdit={() => {}}
          onDismiss={(id) => saves.dismiss(id)}
        />
      )}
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
