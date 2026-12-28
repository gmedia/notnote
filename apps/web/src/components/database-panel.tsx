import { createElement as h, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { formatRequestError } from '../api.js';
import {
  buildCreateDatabaseInput,
  createDatabaseClient,
  renderCellValue,
  validateCreatePropertyNames,
} from '../database-client.js';
import type { DatabaseItemDto, DatabaseRowDto, RowFilterParams } from '../database-client.js';
import {
  DATABASE_COLUMN_TYPES,
  INITIAL_PANEL_ERRORS,
  buildRowValuesFromDraft,
  filterOpsForType,
  filterParamsMessage,
  isEmptyFilterOp,
  isSortableType,
  reducePanelErrors,
  shouldApplyAsyncResult,
  tableLoadDecision,
} from '../database-values.js';
import type { DatabaseType, PanelErrorState } from '../database-values.js';
import { groupRowsForBoard, pickBoardGroupProperty } from '../board-model.js';
import type { BoardRowLike } from '../board-model.js';

type Props = { readonly workspaceId: string; readonly subject: string };
type FilterState = Required<RowFilterParams>;
type OptionPair = readonly [string, string];
type ViewMode = 'table' | 'board';
type BoardStatus = 'loading' | 'ready' | 'error';
type PendingColumn = { readonly name: string; readonly type: DatabaseType };
type InnerProps = Props & { viewMode: ViewMode; setViewMode: (m: ViewMode) => void };
export type GroupCandidate = { readonly name: string; readonly type: string };
type BoardData = {
  readonly scope: string;
  readonly rows: readonly DatabaseRowDto[];
  readonly status: BoardStatus;
  readonly error: string | null;
};
const INIT_FILTER = { filterProp: '', op: 'eq', value: '', sortProp: '', order: 'asc' as const };
const alertBox = (id: string, msg: string | null): ReactElement | null =>
  msg !== null ? h('div', { key: id, role: 'alert', 'data-testid': id }, msg) : null;

export function panelErrorAlerts(errors: PanelErrorState): ReactElement[] {
  const entries: ReadonlyArray<readonly [string, string | null]> = [
    ['db-error', errors.createError ?? errors.rowError ?? errors.listError ?? errors.filterError],
    ['create-error', errors.createError],
    ['row-add-error', errors.rowError],
    ['list-error', errors.listError],
    ['filter-error', errors.filterError],
  ];
  const out: ReactElement[] = [];
  for (const [id, msg] of entries) {
    const el = alertBox(id, msg);
    if (el !== null) out.push(el);
  }
  return out;
}
const checkboxVal = (v: string): string => (v === 'false' ? 'false' : 'true');
const BOARD_CANDIDATE_TYPES: ReadonlySet<string> = new Set(['select', 'status', 'text', 'title']);
const pairOf = (vals: readonly string[]): OptionPair[] => vals.map((v) => [v, v] as const);
const ORDER_OPTIONS = pairOf(['asc', 'desc']);

function rowInputType(type: DatabaseType): 'checkbox' | 'date' | 'number' | 'text' {
  if (type === 'checkbox' || type === 'date' || type === 'number') return type;
  return 'text';
}

type SelectArgs = [string, string, string, OptionPair[], (v: string) => void, string?, boolean?];
function selectElement(
  ...[id, label, value, options, onChange, testId, disabled]: SelectArgs
): ReactElement {
  return (
    <select
      key={id}
      aria-label={label}
      id={id}
      {...(testId !== undefined ? { 'data-testid': testId } : {})}
      disabled={disabled === true}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    >
      {options.map(([v, l]) => h('option', { key: v, value: v }, l))}
    </select>
  );
}

const cell = (name: string, v: unknown): ReactElement =>
  h('td', { key: name, 'data-column': name }, renderCellValue(v));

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

export function DatabasePanel(props: Props): ReactElement {
  const [viewMode, setViewMode] = useState<ViewMode>('table');
  const scopeKey = `${props.workspaceId}:${props.subject}`;
  return (
    <DatabaseWorkspacePanel
      key={scopeKey}
      {...props}
      viewMode={viewMode}
      setViewMode={setViewMode}
    />
  );
}

function DatabaseWorkspacePanel({
  workspaceId,
  subject,
  viewMode,
  setViewMode,
}: InnerProps): ReactElement {
  const scopeKey = `${workspaceId}:${subject}`;
  const api = useMemo(() => createDatabaseClient({ workspaceId, subject }), [workspaceId, subject]);
  const scopeRef = useRef(scopeKey);
  scopeRef.current = scopeKey;
  const mountedRef = useRef(true);
  const [databases, setDatabases] = useState<readonly DatabaseItemDto[]>([]);
  const [selectedDs, setSelectedDs] = useState('');
  const selectedDsRef = useRef('');
  selectedDsRef.current = selectedDs;
  const [rows, setRows] = useState<readonly DatabaseRowDto[]>([]);
  const [errors, dispatchError] = useReducer(reducePanelErrors, INITIAL_PANEL_ERRORS);
  const [listDatabasesPending, setListDatabasesPending] = useState(true);
  const [createPending, setCreatePending] = useState(false);
  const [rowPending, setRowPending] = useState(false);
  const [createRefreshFailed, setCreateRefreshFailed] = useState(false);
  const [dbTitle, setDbTitle] = useState('');
  const [textPropName, setTextPropName] = useState('');
  const [numberPropName, setNumberPropName] = useState('');
  const [checkboxPropName, setCheckboxPropName] = useState('');
  const [newColumnName, setNewColumnName] = useState('');
  const [newColumnType, setNewColumnType] = useState<DatabaseType>('text');
  const [pendingColumns, setPendingColumns] = useState<readonly PendingColumn[]>([]);
  const [drafts, setDrafts] = useState<ReadonlyMap<string, string | boolean>>(new Map());
  const [filter, setFilter] = useState<FilterState>(INIT_FILTER);
  const [groupProp, setGroupProp] = useState('');
  const [boardData, setBoardData] = useState<BoardData>({
    scope: '',
    rows: [],
    status: 'ready',
    error: null,
  });
  const [boardRefreshSeq, setBoardRefreshSeq] = useState(0);
  const filterReqRef = useRef(0);
  const rowReqRef = useRef(0);
  const rowsLoadSeqRef = useRef(0);
  const createBusyRef = useRef(false);
  const createdDsIdRef = useRef<string | null>(null);
  const liveInScope = (scope: string): boolean =>
    shouldApplyAsyncResult(scopeRef.current, scope, mountedRef.current);
  const selDb = databases.find((d) => d.dataSourceId === selectedDs);
  const orderedProps = [...(selDb?.properties ?? [])].sort((a, b) => a.position - b.position);
  const filterPropDto = orderedProps.find((p) => p.name === filter.filterProp);
  const availableOps = filterOpsForType(filterPropDto ? filterPropDto.type : 'title');
  const effectiveOp = availableOps.find((o) => o === filter.op) ?? availableOps[0] ?? 'eq';
  const isCheckboxFilter = filterPropDto?.type === 'checkbox';
  const effectiveFilterValue = isCheckboxFilter ? checkboxVal(filter.value) : filter.value;
  const effectiveSortProp = orderedProps.some(
    (p) => p.name === filter.sortProp && isSortableType(p.type),
  )
    ? filter.sortProp
    : '';
  const effectiveParams: RowFilterParams = {
    filterProp: filter.filterProp,
    op: effectiveOp,
    value: isEmptyFilterOp(effectiveOp) ? '' : effectiveFilterValue,
    sortProp: effectiveSortProp,
    order: filter.order,
  };
  const appliedParamsRef = useRef<RowFilterParams>(INIT_FILTER);

  const runListRows = async (
    dataSourceId: string,
    params: RowFilterParams,
    capturedScope: string,
    channel: 'list' | 'filter',
  ): Promise<void> => {
    const loadSeq = ++rowsLoadSeqRef.current;
    const filterSeq = channel === 'filter' ? ++filterReqRef.current : filterReqRef.current;
    const decide = (): { readonly writeRows: boolean; readonly writeError: boolean } =>
      tableLoadDecision({
        scopeMatches: liveInScope(capturedScope) && selectedDsRef.current === dataSourceId,
        isLatestTableLoad: loadSeq === rowsLoadSeqRef.current,
        isLatestFilter: filterSeq === filterReqRef.current,
        channel,
      });
    try {
      const loaded = await api.listRows(dataSourceId, params);
      const d = decide();
      if (d.writeRows) setRows(loaded);
      if (d.writeError) dispatchError({ type: channel, message: null });
    } catch (err) {
      const d = decide();
      if (d.writeRows) setRows([]);
      if (d.writeError) dispatchError({ type: channel, message: formatRequestError(err) });
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    const capturedScope = scopeRef.current;
    const load = async (): Promise<void> => {
      try {
        const dbs = await api.listDatabases();
        if (!liveInScope(capturedScope)) return;
        setDatabases(dbs);
        const search = typeof window === 'undefined' ? '' : window.location.search;
        const match = dbs.find((d) => d.dataSourceId === new URLSearchParams(search).get('db'));
        if (match === undefined) return;
        selectedDsRef.current = match.dataSourceId;
        setSelectedDs(match.dataSourceId);
        await runListRows(match.dataSourceId, INIT_FILTER, capturedScope, 'list');
      } catch (err) {
        if (!liveInScope(capturedScope)) return;
        setDatabases([]);
        dispatchError({ type: 'list', message: formatRequestError(err) });
      } finally {
        if (liveInScope(capturedScope)) setListDatabasesPending(false);
      }
    };
    void load();
    return () => {
      mountedRef.current = false;
    };
  }, [api]);

  const boardScope = JSON.stringify([subject, workspaceId, selectedDs]);
  useEffect(() => {
    if (viewMode !== 'board') return;
    if (selectedDs === '') {
      setBoardData({ scope: boardScope, rows: [], status: 'ready', error: null });
      return;
    }
    let cancelled = false;
    setBoardData({ scope: boardScope, rows: [], status: 'loading', error: null });
    const loadBoard = async (): Promise<void> => {
      try {
        const loaded = await api.listRows(selectedDs);
        if (cancelled) return;
        setBoardData({ scope: boardScope, rows: loaded, status: 'ready', error: null });
      } catch (err) {
        if (cancelled) return;
        setBoardData({
          scope: boardScope,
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
  }, [viewMode, selectedDs, boardScope, boardRefreshSeq, api]);

  const selectDb = (nextDataSourceId: string): void => {
    const capturedScope = scopeRef.current;
    selectedDsRef.current = nextDataSourceId;
    appliedParamsRef.current = INIT_FILTER;
    filterReqRef.current += 1;
    rowReqRef.current += 1;
    rowsLoadSeqRef.current += 1;
    setSelectedDs(nextDataSourceId);
    replaceDbUrlParam(nextDataSourceId);
    setDrafts(new Map());
    setFilter(INIT_FILTER);
    setRows([]);
    dispatchError({ type: 'filter', message: null });
    dispatchError({ type: 'list', message: null });
    dispatchError({ type: 'row', message: null });
    if (nextDataSourceId !== '') {
      void runListRows(nextDataSourceId, INIT_FILTER, capturedScope, 'list');
    }
  };
  const changeFilterProp = (filterProp: string): void => {
    const dto = orderedProps.find((p) => p.name === filterProp);
    const nextOps = filterOpsForType(dto ? dto.type : 'title');
    setFilter({
      ...filter,
      filterProp,
      op: nextOps.find((o) => o === filter.op) ?? nextOps[0] ?? 'eq',
    });
  };
  const createFields = [
    ['New database title', dbTitle, setDbTitle],
    ['Text property name', textPropName, setTextPropName],
    ['Number property name', numberPropName, setNumberPropName],
    ['Checkbox property name', checkboxPropName, setCheckboxPropName],
  ] as const;
  const setCreateError = (message: string | null): void =>
    dispatchError({ type: 'create', message });

  const applyCreatedDatabase = (dbs: readonly DatabaseItemDto[], createdDsId: string): boolean => {
    if (!dbs.some((d) => d.dataSourceId === createdDsId)) return false;
    setDatabases(dbs);
    selectedDsRef.current = createdDsId;
    setSelectedDs(createdDsId);
    appliedParamsRef.current = INIT_FILTER;
    filterReqRef.current += 1;
    rowReqRef.current += 1;
    rowsLoadSeqRef.current += 1;
    setFilter(INIT_FILTER);
    setDrafts(new Map());
    setRows([]);
    dispatchError({ type: 'filter', message: null });
    dispatchError({ type: 'row', message: null });
    replaceDbUrlParam(createdDsId);
    setPendingColumns([]);
    setNewColumnName('');
    for (const f of createFields) f[2]('');
    createdDsIdRef.current = null;
    setCreateRefreshFailed(false);
    setCreateError(null);
    return true;
  };

  const createLocked = createPending || createRefreshFailed;
  const handleAddColumn = (): void => {
    if (createBusyRef.current || createLocked) return;
    const name = newColumnName.trim();
    const taken = new Set<string>(['Name', ...pendingColumns.map((c) => c.name)]);
    for (const raw of [textPropName, numberPropName, checkboxPropName]) {
      if (raw.trim() !== '') taken.add(raw.trim());
    }
    if (name === '' || name.length > 100) setCreateError('Column name must be 1..100 characters');
    else if (taken.has(name)) setCreateError(`Duplicate column name: ${name}`);
    else {
      setPendingColumns((prev) => [...prev, { name, type: newColumnType }]);
      setNewColumnName('');
      setCreateError(null);
    }
  };

  const handleCreateDatabase = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (createBusyRef.current || createPending || createdDsIdRef.current !== null) return;
    const base = buildCreateDatabaseInput(dbTitle, {
      text: textPropName,
      number: numberPropName,
      checkbox: checkboxPropName,
    });
    const properties = [...base.properties, ...pendingColumns];
    const namesCheck = validateCreatePropertyNames(properties);
    if (!namesCheck.ok) {
      setCreateError(namesCheck.message);
      return;
    }
    createBusyRef.current = true;
    const capturedScope = scopeRef.current;
    setCreatePending(true);
    setCreateError(null);
    setCreateRefreshFailed(false);
    let createdDsId: string | null = null;
    try {
      const created = await api.createDatabase({ title: base.title, properties });
      createdDsId = created.dataSourceId;
      createdDsIdRef.current = createdDsId;
      if (!liveInScope(capturedScope)) return;
      const dbs = await api.listDatabases();
      if (!liveInScope(capturedScope)) return;
      if (!applyCreatedDatabase(dbs, createdDsId)) {
        throw new Error('Created database missing from refreshed list');
      }
      await runListRows(createdDsId, INIT_FILTER, capturedScope, 'list');
      if (!liveInScope(capturedScope)) return;
    } catch (err) {
      if (!liveInScope(capturedScope)) return;
      if (createdDsId !== null) {
        setCreateRefreshFailed(true);
        setCreateError('Database created, but refreshing list failed. Retry loading databases.');
      } else setCreateError(formatRequestError(err));
    } finally {
      if (liveInScope(capturedScope)) {
        createBusyRef.current = false;
        setCreatePending(false);
      }
    }
  };

  const handleRetryListRefresh = async (): Promise<void> => {
    const createdDsId = createdDsIdRef.current;
    if (createdDsId === null || createBusyRef.current) return;
    createBusyRef.current = true;
    const capturedScope = scopeRef.current;
    setCreatePending(true);
    try {
      const dbs = await api.listDatabases();
      if (!liveInScope(capturedScope)) return;
      if (!applyCreatedDatabase(dbs, createdDsId)) {
        throw new Error('Created database missing from refreshed list');
      }
      await runListRows(createdDsId, INIT_FILTER, capturedScope, 'list');
      if (!liveInScope(capturedScope)) return;
    } catch {
      if (!liveInScope(capturedScope)) return;
      setCreateRefreshFailed(true);
      setCreateError('Database created, but refreshing list failed. Retry loading databases.');
    } finally {
      if (liveInScope(capturedScope)) {
        createBusyRef.current = false;
        setCreatePending(false);
      }
    }
  };

  const handleAddRow = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (selDb === undefined || rowPending) return;
    const capturedScope = scopeRef.current;
    const dsId = selDb.dataSourceId;
    const seq = ++rowReqRef.current;
    const built = buildRowValuesFromDraft(orderedProps, drafts);
    if (!built.ok) {
      dispatchError({ type: 'row', message: built.message });
      return;
    }
    dispatchError({ type: 'row', message: null });
    setRowPending(true);
    const rowLive = (): boolean =>
      liveInScope(capturedScope) && selectedDsRef.current === dsId && seq === rowReqRef.current;
    try {
      await api.addRow(dsId, built.values);
      if (!rowLive()) return;
      setDrafts(new Map());
      await runListRows(dsId, appliedParamsRef.current, capturedScope, 'list');
    } catch (err) {
      if (rowLive()) dispatchError({ type: 'row', message: formatRequestError(err) });
    } finally {
      if (liveInScope(capturedScope)) setRowPending(false);
    }
  };

  const withEmpty = (text: string, rest: OptionPair[]): OptionPair[] => [['', text], ...rest];
  const dbOptions = withEmpty(
    'Select a database',
    databases.map((d) => [d.dataSourceId, d.title] as const),
  );
  const filterPropOptions = withEmpty('No filter', pairOf(orderedProps.map((p) => p.name)));
  const sortPropOptions = withEmpty(
    'No sort',
    pairOf(orderedProps.filter((p) => isSortableType(p.type)).map((p) => p.name)),
  );
  const busy = createPending || listDatabasesPending || createRefreshFailed;
  const applyFilterSort = (): void => {
    if (selectedDs === '') return;
    const capturedScope = scopeRef.current;
    const message = filterParamsMessage(filter.filterProp, effectiveOp, effectiveFilterValue);
    if (message !== null) {
      filterReqRef.current += 1;
      rowsLoadSeqRef.current += 1;
      dispatchError({ type: 'filter', message });
      return;
    }
    appliedParamsRef.current = effectiveParams;
    dispatchError({ type: 'filter', message: null });
    void runListRows(selectedDs, effectiveParams, capturedScope, 'filter');
  };
  const patchFilter = (patch: Partial<FilterState>): void => setFilter((s) => ({ ...s, ...patch }));
  const setFilterOp = (op: string): void => patchFilter({ op });
  const setFilterSortProp = (sortProp: string): void => patchFilter({ sortProp });
  const setOrder = (o: string): void => patchFilter({ order: o === 'desc' ? 'desc' : 'asc' });
  const filterSelects = [
    ['filter-prop', 'Filter property', filter.filterProp, filterPropOptions, changeFilterProp],
    ['filter-op', 'Filter operator', effectiveOp, pairOf(availableOps), setFilterOp],
    ['sort-prop', 'Sort property', effectiveSortProp, sortPropOptions, setFilterSortProp],
    ['sort-order', 'Sort order', filter.order, ORDER_OPTIONS, setOrder],
  ] as const;
  const listDatabasesLoading = listDatabasesPending;
  const draftText = (name: string): string => {
    const v = drafts.get(name);
    return typeof v === 'string' ? v : '';
  };
  const boardScopeMatches = boardData.scope === boardScope;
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
      {panelErrorAlerts(errors)}
      {createRefreshFailed
        ? h(
            'button',
            {
              type: 'button',
              disabled: createPending,
              onClick: () => void handleRetryListRefresh(),
            },
            'Retry',
          )
        : null}
      {selectElement('database-select', 'Select database', selectedDs, dbOptions, selectDb)}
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
                disabled: createLocked,
                onChange: (e: FormEvent<HTMLInputElement>) => setter(e.currentTarget.value),
              }),
            )}
            {h('input', {
              'aria-label': 'New column name',
              'data-testid': 'new-column-name',
              value: newColumnName,
              disabled: createLocked,
              onChange: (e: FormEvent<HTMLInputElement>) => setNewColumnName(e.currentTarget.value),
            })}
            {selectElement(
              'new-column-type',
              'New column type',
              newColumnType,
              pairOf(DATABASE_COLUMN_TYPES),
              (v) => {
                const t = DATABASE_COLUMN_TYPES.find((x) => x === v);
                if (t !== undefined) setNewColumnType(t);
              },
              'new-column-type',
              createLocked,
            )}
            {h(
              'button',
              {
                type: 'button',
                'data-testid': 'add-column-button',
                disabled: createLocked,
                onClick: handleAddColumn,
              },
              'Add column',
            )}
            <ul>
              {pendingColumns.map((c) =>
                h('li', { key: c.name, 'data-testid': 'pending-column' }, `${c.name} (${c.type})`),
              )}
            </ul>
            {h('button', { type: 'submit', disabled: busy }, 'Create database')}
          </form>
        </>
      ) : null}
      {viewMode === 'table' && selDb !== undefined ? (
        <div>
          <form aria-label="Add row" onSubmit={(e) => void handleAddRow(e)}>
            {orderedProps.map((p) =>
              h('input', {
                key: p.name,
                'aria-label': `Row ${p.name}`,
                type: rowInputType(p.type),
                ...(p.type === 'number' ? { step: 'any' } : {}),
                ...(p.type === 'multi_select' ? { placeholder: 'Comma-separated' } : {}),
                ...(p.type === 'checkbox'
                  ? { checked: drafts.get(p.name) === true }
                  : { value: draftText(p.name) }),
                onChange: (e) => {
                  const el = e.currentTarget;
                  const next = p.type === 'checkbox' ? el.checked : el.value;
                  setDrafts((st) => new Map(st).set(p.name, next));
                },
              }),
            )}
            {h('button', { type: 'submit', disabled: rowPending }, 'Add row')}
          </form>
          <div>
            {filterSelects.map(([id, label, value, options, onChange]) =>
              selectElement(id, label, value, options, onChange),
            )}
            {isCheckboxFilter
              ? selectElement(
                  'filter-value',
                  'Filter value',
                  effectiveFilterValue,
                  [
                    ['true', 'true'],
                    ['false', 'false'],
                  ],
                  (v) => patchFilter({ value: v }),
                )
              : h('input', {
                  'aria-label': 'Filter value',
                  id: 'filter-value',
                  type: 'text',
                  value: isEmptyFilterOp(effectiveOp) ? '' : filter.value,
                  disabled: isEmptyFilterOp(effectiveOp),
                  onChange: (e: FormEvent<HTMLInputElement>) =>
                    patchFilter({ value: e.currentTarget.value }),
                })}
            {h('button', { type: 'button', onClick: applyFilterSort }, 'Apply filter and sort')}
            <div data-testid="db-rows-count">{rows.length}</div>
          </div>
          <table aria-label="Database rows">
            <thead>
              <tr>{orderedProps.map((p) => h('th', { key: p.name }, p.name))}</tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} data-row-id={r.id}>
                  {orderedProps.map((p) => cell(p.name, r.values[p.name]))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}
