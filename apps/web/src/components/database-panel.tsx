import { createElement as h, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { formatRequestError } from '../api.js';
import {
  buildCreateDatabaseInput,
  createDatabaseClient,
  renderCellValue,
} from '../database-client.js';
import type {
  CreateDatabasePropertyInput,
  DatabaseItemDto,
  DatabasePropertyDto,
  DatabaseRowDto,
  RowFilterParams,
} from '../database-client.js';
import {
  DATABASE_COLUMN_TYPES,
  buildRowValuesFromDraft,
  filterOpsForType,
  isEmptyFilterOp,
  isSortableType,
} from '../database-values.js';
import type { DatabaseType, RowFilterOpName } from '../database-values.js';
import { groupRowsForBoard, pickBoardGroupProperty } from '../board-model.js';
import type { BoardRowLike } from '../board-model.js';

type Props = { readonly workspaceId: string; readonly subject: string };
type FilterState = Required<RowFilterParams>;
type OptionPair = readonly [string, string];
type ViewMode = 'table' | 'board';
type BoardStatus = 'loading' | 'ready' | 'error';
export type GroupCandidate = { readonly name: string; readonly type: string };
type BoardData = {
  readonly scope: string;
  readonly rows: readonly DatabaseRowDto[];
  readonly status: BoardStatus;
  readonly error: string | null;
};
const INIT_FILTER = { filterProp: '', op: 'eq', value: '', sortProp: '', order: 'asc' as const };
const INPUT_TYPE: Record<DatabaseType, 'text' | 'number' | 'checkbox' | 'date'> = {
  title: 'text',
  text: 'text',
  number: 'number',
  checkbox: 'checkbox',
  select: 'text',
  multi_select: 'text',
  status: 'text',
  date: 'date',
  url: 'text',
  email: 'text',
  phone: 'text',
};
const BOARD_CANDIDATE_TYPES: ReadonlySet<string> = new Set(['select', 'status', 'text', 'title']);
const pairOf = (vals: readonly string[]): OptionPair[] => vals.map((v) => [v, v] as const);
const ORDER_OPTIONS = pairOf(['asc', 'desc']);
const NUL = String.fromCharCode(0);
const NUMBER_QUERY_PATTERN = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isCleanColumnText(value: string, max: number): boolean {
  return value.length >= 1 && value.length <= max && !value.includes(NUL);
}

function isValidIsoDateValue(value: string): boolean {
  if (!ISO_DATE_PATTERN.test(value)) return false;
  const t = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === value;
}

function effectiveOpForType(type: DatabaseType | null, op: string): RowFilterOpName {
  const ops = filterOpsForType(type ?? 'text');
  return ops.find((candidate) => candidate === op) ?? ops[0] ?? 'eq';
}

function effectiveSortPropFor(props: readonly DatabasePropertyDto[], sortProp: string): string {
  return props.some((p) => p.name === sortProp && isSortableType(p.type)) ? sortProp : '';
}

type EffectiveFilterResult =
  | { readonly ok: true; readonly params: RowFilterParams }
  | { readonly ok: false; readonly message: string };

function buildEffectiveFilterParams(
  props: readonly DatabasePropertyDto[],
  filter: FilterState,
): EffectiveFilterResult {
  const sortProp = effectiveSortPropFor(props, filter.sortProp);
  const sortPart: RowFilterParams = sortProp === '' ? {} : { sortProp, order: filter.order };
  const fp = props.find((item) => item.name === filter.filterProp);
  if (fp === undefined) return { ok: true, params: { ...sortPart } };
  const op = effectiveOpForType(fp.type, filter.op);
  if (isEmptyFilterOp(op)) {
    return { ok: true, params: { filterProp: fp.name, op, value: '', ...sortPart } };
  }
  const value =
    fp.type === 'checkbox' ? (filter.value === 'false' ? 'false' : 'true') : filter.value;
  if (op === 'starts_with' && value.length < 1) {
    return { ok: false, message: `Filter value for ${fp.name} must not be empty for starts_with` };
  }
  if (
    fp.type === 'number' &&
    (!NUMBER_QUERY_PATTERN.test(value) || !Number.isFinite(Number(value)))
  ) {
    return { ok: false, message: `Filter value for ${fp.name} must be a finite number` };
  }
  if (fp.type === 'date' && !isValidIsoDateValue(value)) {
    return { ok: false, message: `Filter value for ${fp.name} must be a valid YYYY-MM-DD date` };
  }
  return { ok: true, params: { filterProp: fp.name, op, value, ...sortPart } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDatabaseType(value: unknown): value is DatabaseType {
  return typeof value === 'string' && (DATABASE_COLUMN_TYPES as readonly string[]).includes(value);
}

function sanitizeProperties(value: unknown): DatabasePropertyDto[] {
  if (!Array.isArray(value)) return [];
  const out: DatabasePropertyDto[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const name = item['name'];
    const type = item['type'];
    const position = item['position'];
    if (typeof name !== 'string' || !isDatabaseType(type)) continue;
    if (typeof position !== 'number' || !Number.isInteger(position) || position < 0) continue;
    out.push({ name, type, position });
  }
  return out;
}

function mergeProperties(
  serverProps: readonly DatabasePropertyDto[],
  extraProps: readonly DatabasePropertyDto[],
): DatabasePropertyDto[] {
  const byName = new Map<string, DatabasePropertyDto>();
  for (const p of extraProps) byName.set(p.name, p);
  for (const p of serverProps) byName.set(p.name, p);
  return [...byName.values()].sort((a, b) => a.position - b.position);
}

function schemaStorageKey(subject: string, workspaceId: string, dataSourceId: string): string {
  return `notnote:db-schema:${subject}:${workspaceId}:${dataSourceId}`;
}

function readStoredSchema(
  subject: string,
  workspaceId: string,
  dataSourceId: string,
): DatabasePropertyDto[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.sessionStorage.getItem(schemaStorageKey(subject, workspaceId, dataSourceId));
    if (raw === null) return [];
    return sanitizeProperties(JSON.parse(raw) as unknown);
  } catch {
    return [];
  }
}

function writeStoredSchema(
  subject: string,
  workspaceId: string,
  dataSourceId: string,
  props: readonly DatabasePropertyDto[],
): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(
      schemaStorageKey(subject, workspaceId, dataSourceId),
      JSON.stringify(props),
    );
  } catch {
    return;
  }
}

function validateNewDatabaseInput(
  title: string,
  properties: readonly CreateDatabasePropertyInput[],
): string | null {
  if (!isCleanColumnText(title, 200)) return 'Database title must be 1-200 characters';
  if (properties.length > 30) return 'At most 30 columns are allowed';
  if (properties.filter((p) => p.type === 'title').length !== 1) {
    return 'Database needs exactly one title column (Name)';
  }
  const seen = new Set<string>();
  for (const p of properties) {
    if (!isCleanColumnText(p.name, 100) || p.name.trim() === '') {
      return `Invalid column name: ${p.name}`;
    }
    if (seen.has(p.name)) return `Duplicate column name: ${p.name}`;
    seen.add(p.name);
  }
  return null;
}

type SelectArgs = [string, string, string, OptionPair[], (v: string) => void];
function selectElement(...[id, label, value, options, onChange]: SelectArgs): ReactElement {
  return (
    <select
      key={id}
      aria-label={label}
      id={id}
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

export function DatabasePanel({ workspaceId, subject }: Props): ReactElement {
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
  const setDatabases = (items: readonly DatabaseItemDto[]): void => {
    setDatabasesState({ scope: identity, items });
  };
  const enrichDatabases = (dbs: readonly DatabaseItemDto[]): DatabaseItemDto[] =>
    dbs.map((d) => {
      const stored = readStoredSchema(subject, workspaceId, d.dataSourceId);
      if (stored.length === 0) return d;
      return { ...d, properties: mergeProperties(d.properties, stored) };
    });
  const setSelectedDs = (dsId: string): void => {
    setSelectedDsState({ scope: identity, dsId });
  };
  const [rows, setRows] = useState<readonly DatabaseRowDto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [listDatabasesPending, setListDatabasesPending] = useState(true);
  const [createPending, setCreatePending] = useState(false);
  const [rowPending, setRowPending] = useState(false);
  const [dbTitle, setDbTitle] = useState('');
  const [textPropName, setTextPropName] = useState('');
  const [numberPropName, setNumberPropName] = useState('');
  const [checkboxPropName, setCheckboxPropName] = useState('');
  const [newColumnName, setNewColumnName] = useState('');
  const [newColumnType, setNewColumnType] = useState<DatabaseType>('text');
  const [pendingColumnsState, setPendingColumnsState] = useState<{
    readonly scope: string;
    readonly items: readonly CreateDatabasePropertyInput[];
  }>({ scope: identity, items: [] });
  const pendingColumns = pendingColumnsState.scope === identity ? pendingColumnsState.items : [];
  const setPendingColumns = (items: readonly CreateDatabasePropertyInput[]): void => {
    setPendingColumnsState({ scope: identity, items });
  };
  const [drafts, setDrafts] = useState<ReadonlyMap<string, string | boolean>>(new Map());
  const [filter, setFilter] = useState<FilterState>(INIT_FILTER);
  const [prevIdentity, setPrevIdentity] = useState(identity);
  if (prevIdentity !== identity) {
    setPrevIdentity(identity);
    setRows([]);
    setDrafts(new Map());
    setFilter(INIT_FILTER);
    setError(null);
    setDbTitle('');
    setTextPropName('');
    setNumberPropName('');
    setCheckboxPropName('');
    setNewColumnName('');
  }
  const [viewMode, setViewMode] = useState<ViewMode>('table');
  const [groupProp, setGroupProp] = useState('');
  const [boardData, setBoardData] = useState<BoardData>({
    scope: '',
    rows: [],
    status: 'ready',
    error: null,
  });
  const [boardRefreshSeq, setBoardRefreshSeq] = useState(0);
  const mountedRef = useRef(true);
  const rowsSeqRef = useRef(0);
  const errorSeqRef = useRef(0);
  const viewRef = useRef({ dsId: '' });
  const appliedFilterRef = useRef<{ readonly dsId: string; readonly params: RowFilterParams }>({
    dsId: '',
    params: {},
  });
  useEffect(() => {
    viewRef.current = { dsId: selectedDs };
  });
  const runListRows = async (dataSourceId: string, params?: RowFilterParams): Promise<boolean> => {
    const seq = ++rowsSeqRef.current;
    const errSeq = ++errorSeqRef.current;
    setError(null);
    try {
      const loaded = await api.listRows(dataSourceId, params);
      if (!mountedRef.current || seq !== rowsSeqRef.current) return false;
      setRows(loaded);
      if (errSeq === errorSeqRef.current) setError(null);
      return true;
    } catch (err) {
      if (!mountedRef.current || seq !== rowsSeqRef.current) return false;
      setRows([]);
      if (errSeq === errorSeqRef.current) setError(formatRequestError(err));
      return false;
    }
  };
  useEffect(() => {
    let cancelled = false;
    mountedRef.current = true;
    viewRef.current = { dsId: '' };
    appliedFilterRef.current = { dsId: '', params: {} };
    setListDatabasesPending(true);
    setError(null);
    const load = async (): Promise<void> => {
      try {
        const dbs = enrichDatabases(await api.listDatabases());
        if (cancelled) return;
        setDatabases(dbs);
        const search = typeof window === 'undefined' ? '' : window.location.search;
        const match = dbs.find((d) => d.dataSourceId === new URLSearchParams(search).get('db'));
        if (match === undefined) return;
        viewRef.current = { dsId: match.dataSourceId };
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
  const resetViewControls = (): void => {
    setDrafts(new Map());
    setFilter(INIT_FILTER);
  };
  const selDb = databases.find((d) => d.dataSourceId === selectedDs);
  const orderedProps = [...(selDb?.properties ?? [])].sort((a, b) => a.position - b.position);
  const filterPropDto = orderedProps.find((p) => p.name === filter.filterProp);
  const selectedFilterType: DatabaseType | null = filterPropDto ? filterPropDto.type : null;
  const allowedOps = filterOpsForType(selectedFilterType ?? 'text');
  const effectiveOp = effectiveOpForType(selectedFilterType, filter.op);
  const effectiveSortProp = effectiveSortPropFor(orderedProps, filter.sortProp);
  const selectDb = (nextDataSourceId: string): void => {
    setError(null);
    errorSeqRef.current += 1;
    viewRef.current = { dsId: nextDataSourceId };
    appliedFilterRef.current = { dsId: nextDataSourceId, params: {} };
    setSelectedDs(nextDataSourceId);
    replaceDbUrlParam(nextDataSourceId);
    resetViewControls();
    setRows([]);
    if (nextDataSourceId === '') {
      rowsSeqRef.current += 1;
      return;
    }
    void runListRows(nextDataSourceId);
  };
  const changeFilterProp = (nextFilterProp: string): void => {
    const nextType = orderedProps.find((p) => p.name === nextFilterProp)?.type ?? null;
    const nextOps = filterOpsForType(nextType ?? 'text');
    const op = nextOps.find((candidate) => candidate === filter.op) ?? nextOps[0] ?? 'eq';
    const value =
      nextType === 'checkbox' && filter.value !== 'true' && filter.value !== 'false'
        ? 'true'
        : filter.value;
    setFilter({ ...filter, filterProp: nextFilterProp, op, value });
  };
  const createFields = [
    ['New database title', dbTitle, setDbTitle],
    ['Text property name', textPropName, setTextPropName],
    ['Number property name', numberPropName, setNumberPropName],
    ['Checkbox property name', checkboxPropName, setCheckboxPropName],
  ] as const;
  const addPendingColumn = (): void => {
    const name = newColumnName.trim();
    const fail = (message: string): void => {
      errorSeqRef.current += 1;
      setError(message);
    };
    if (!isCleanColumnText(name, 100)) {
      fail('Column name must be 1-100 characters');
      return;
    }
    if (newColumnType === 'title') {
      fail('Name is already the title column; choose a non-title type');
      return;
    }
    const taken = new Set<string>(['Name', ...pendingColumns.map((c) => c.name)]);
    for (const opt of [textPropName, numberPropName, checkboxPropName]) {
      const trimmed = opt.trim();
      if (trimmed !== '') taken.add(trimmed);
    }
    if (taken.has(name)) {
      fail(`Duplicate column name: ${name}`);
      return;
    }
    setError(null);
    setPendingColumns([...pendingColumns, { name, type: newColumnType }]);
    setNewColumnName('');
  };
  const handleCreateDatabase = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (createPending) return;
    setError(null);
    const errSeq = ++errorSeqRef.current;
    const names = { text: textPropName, number: numberPropName, checkbox: checkboxPropName };
    const base = buildCreateDatabaseInput(dbTitle, names);
    const properties: CreateDatabasePropertyInput[] = [
      ...base.properties,
      ...pendingColumns.map((c) => ({ name: c.name, type: c.type })),
    ];
    const invalid = validateNewDatabaseInput(base.title, properties);
    if (invalid !== null) {
      setError(invalid);
      return;
    }
    setCreatePending(true);
    try {
      const created = await api.createDatabase({ title: base.title, properties });
      if (!mountedRef.current) return;
      const fullProps = sanitizeProperties(created.properties);
      if (fullProps.length > 0) {
        writeStoredSchema(subject, workspaceId, created.dataSourceId, fullProps);
      }
      const dbs = enrichDatabases(await api.listDatabases());
      if (!mountedRef.current) return;
      setDatabases(
        dbs.map((d) =>
          d.dataSourceId === created.dataSourceId && fullProps.length > 0
            ? { ...d, properties: mergeProperties(d.properties, fullProps) }
            : d,
        ),
      );
      viewRef.current = { dsId: created.dataSourceId };
      appliedFilterRef.current = { dsId: created.dataSourceId, params: {} };
      setSelectedDs(created.dataSourceId);
      resetViewControls();
      setRows([]);
      replaceDbUrlParam(created.dataSourceId);
      for (const f of createFields) f[2]('');
      setNewColumnName('');
      setPendingColumns([]);
      await runListRows(created.dataSourceId);
    } catch (err) {
      if (mountedRef.current && errSeq === errorSeqRef.current) setError(formatRequestError(err));
    } finally {
      if (mountedRef.current) setCreatePending(false);
    }
  };
  const handleAddRow = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (selDb === undefined || rowPending) return;
    setError(null);
    const errSeq = ++errorSeqRef.current;
    const built = buildRowValuesFromDraft(orderedProps, drafts);
    if (!built.ok) {
      setError(built.message);
      return;
    }
    const dsId = selDb.dataSourceId;
    setRowPending(true);
    try {
      await api.addRow(dsId, built.values);
      if (!mountedRef.current || viewRef.current.dsId !== dsId) return;
      setDrafts(new Map());
      const applied =
        appliedFilterRef.current.dsId === dsId ? appliedFilterRef.current.params : undefined;
      await runListRows(dsId, applied);
    } catch (err) {
      if (mountedRef.current && errSeq === errorSeqRef.current) setError(formatRequestError(err));
    } finally {
      if (mountedRef.current) setRowPending(false);
    }
  };
  const withEmpty = (text: string, rest: OptionPair[]): OptionPair[] => [['', text], ...rest];
  const dbOptions = withEmpty(
    'Select a database',
    databases.map((d) => [d.dataSourceId, d.title] as const),
  );
  const filterPropOptions = withEmpty('No filter', pairOf(orderedProps.map((p) => p.name)));
  const sortNames = orderedProps.filter((p) => isSortableType(p.type)).map((p) => p.name);
  const sortPropOptions = withEmpty('No sort', pairOf(sortNames));
  const busy = createPending || listDatabasesPending;
  const applyFilterSort = (): void => {
    if (selectedDs === '') return;
    const res = buildEffectiveFilterParams(orderedProps, filter);
    if (!res.ok) {
      errorSeqRef.current += 1;
      setError(res.message);
      return;
    }
    appliedFilterRef.current = { dsId: selectedDs, params: res.params };
    void runListRows(selectedDs, res.params);
  };
  const patchFilter = (patch: Partial<FilterState>): void => setFilter((s) => ({ ...s, ...patch }));
  const setFilterOp = (op: string): void => patchFilter({ op });
  const setFilterSortProp = (sortProp: string): void => patchFilter({ sortProp });
  const setOrder = (o: string): void => patchFilter({ order: o === 'desc' ? 'desc' : 'asc' });
  const filterSelects = [
    ['filter-prop', 'Filter property', filter.filterProp, filterPropOptions, changeFilterProp],
    ['filter-op', 'Filter operator', effectiveOp, pairOf(allowedOps), setFilterOp],
    ['sort-prop', 'Sort property', effectiveSortProp, sortPropOptions, setFilterSortProp],
    ['sort-order', 'Sort order', filter.order, ORDER_OPTIONS, setOrder],
  ] as const;
  const draftText = (name: string): string => {
    const d = drafts.get(name);
    return typeof d === 'string' ? d : '';
  };
  const newColumnTypeOptions = DATABASE_COLUMN_TYPES.map((t) => [t, t] as const);
  const listDatabasesLoading = listDatabasesPending || databasesState.scope !== identity;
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
      {error !== null ? h('div', { role: 'alert', 'data-testid': 'db-error' }, error) : null}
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
                onChange: (e: FormEvent<HTMLInputElement>) => setter(e.currentTarget.value),
              }),
            )}
            <div>
              <input
                type="text"
                aria-label="New column name"
                data-testid="new-column-name"
                value={newColumnName}
                onChange={(e) => setNewColumnName(e.currentTarget.value)}
              />
              <select
                aria-label="New column type"
                data-testid="new-column-type"
                value={newColumnType}
                onChange={(e) => {
                  const found = DATABASE_COLUMN_TYPES.find((t) => t === e.currentTarget.value);
                  if (found !== undefined) setNewColumnType(found);
                }}
              >
                {newColumnTypeOptions.map(([v, label]) => (
                  <option key={v} value={v}>
                    {label}
                  </option>
                ))}
              </select>
              <button type="button" data-testid="add-column-button" onClick={addPendingColumn}>
                Add column
              </button>
            </div>
            <ul>
              {pendingColumns.map((col) => (
                <li
                  key={col.name}
                  data-testid="pending-column"
                  data-name={col.name}
                >{`${col.name} (${col.type})`}</li>
              ))}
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
                type: INPUT_TYPE[p.type],
                step: p.type === 'number' ? 'any' : undefined,
                ...(p.type === 'multi_select' ? { placeholder: 'Comma-separated' } : {}),
                ...(p.type === 'checkbox'
                  ? { checked: drafts.get(p.name) === true }
                  : { value: draftText(p.name) }),
                onChange: (e) => {
                  const el = e.currentTarget;
                  if (p.type === 'checkbox') setDrafts((st) => new Map(st).set(p.name, el.checked));
                  else setDrafts((st) => new Map(st).set(p.name, el.value));
                },
              }),
            )}
            {h('button', { type: 'submit', disabled: rowPending }, 'Add row')}
          </form>
          <div>
            {filterSelects.map(([id, label, value, options, onChange]) =>
              selectElement(id, label, value, options, onChange),
            )}
            {isEmptyFilterOp(effectiveOp)
              ? h('input', {
                  'aria-label': 'Filter value',
                  id: 'filter-value',
                  type: 'text',
                  value: '',
                  disabled: true,
                  onChange: () => undefined,
                })
              : selectedFilterType === 'checkbox'
                ? selectElement(
                    'filter-value',
                    'Filter value',
                    filter.value === 'false' ? 'false' : 'true',
                    pairOf(['true', 'false']),
                    (v) => patchFilter({ value: v }),
                  )
                : h('input', {
                    'aria-label': 'Filter value',
                    id: 'filter-value',
                    type: 'text',
                    value: filter.value,
                    onChange: (e) => patchFilter({ value: e.currentTarget.value }),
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
