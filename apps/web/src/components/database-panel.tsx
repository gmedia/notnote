import { createElement as h, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { formatRequestError } from '../api.js';
import {
  buildCreateDatabaseInput,
  createDatabaseClient,
  renderCellValue,
} from '../database-client.js';
import type {
  DatabaseItemDto,
  DatabasePropertyDto,
  DatabaseRowDto,
  RowFilterParams,
} from '../database-client.js';

type Props = { readonly workspaceId: string; readonly subject: string };
type FilterState = Required<RowFilterParams>;
type OptionPair = readonly [string, string];
const INIT_FILTER = { filterProp: '', op: 'eq', value: '', sortProp: '', order: 'asc' as const };
const INPUT_TYPE = { title: 'text', text: 'text', number: 'number', checkbox: 'checkbox' } as const;
const pairOf = (vals: readonly string[]): OptionPair[] => vals.map((v) => [v, v] as const);
const ORDER_OPTIONS = pairOf(['asc', 'desc']);

function allowedOpsForType(type: DatabasePropertyDto['type'] | null): readonly string[] {
  if (type === 'number') return ['eq', 'gt', 'lt'];
  if (type === 'checkbox') return ['eq'];
  return ['eq', 'contains'];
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

function replaceDbUrlParam(dsId: string): void {
  if (typeof window === 'undefined') return;
  const url = new URL(window.location.href);
  if (dsId === '') url.searchParams.delete('db');
  else url.searchParams.set('db', dsId);
  window.history.replaceState(null, '', url.toString());
}

export function DatabasePanel({ workspaceId, subject }: Props): ReactElement {
  const api = useMemo(() => createDatabaseClient({ workspaceId, subject }), [workspaceId, subject]);
  const [databases, setDatabases] = useState<readonly DatabaseItemDto[]>([]);
  const [selectedDs, setSelectedDs] = useState('');
  const [rows, setRows] = useState<readonly DatabaseRowDto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [listDatabasesPending, setListDatabasesPending] = useState(true);
  const [createPending, setCreatePending] = useState(false);
  const [rowPending, setRowPending] = useState(false);
  const [dbTitle, setDbTitle] = useState('');
  const [textPropName, setTextPropName] = useState('');
  const [numberPropName, setNumberPropName] = useState('');
  const [checkboxPropName, setCheckboxPropName] = useState('');
  const [textDrafts, setTextDrafts] = useState<ReadonlyMap<string, string>>(new Map());
  const [cbDrafts, setCbDrafts] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [filter, setFilter] = useState<FilterState>(INIT_FILTER);
  const mountedRef = useRef(true);
  const rowsSeqRef = useRef(0);
  const errorSeqRef = useRef(0);
  const viewRef = useRef({ dsId: '', filter: INIT_FILTER as FilterState });
  useEffect(() => {
    viewRef.current = { dsId: selectedDs, filter };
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
    setListDatabasesPending(true);
    setError(null);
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
  const resetViewControls = (): void => {
    setTextDrafts(new Map());
    setCbDrafts(new Map());
    setFilter(INIT_FILTER);
  };
  const selDb = databases.find((d) => d.dataSourceId === selectedDs);
  const orderedProps = [...(selDb?.properties ?? [])].sort((a, b) => a.position - b.position);
  const filterPropDto = orderedProps.find((p) => p.name === filter.filterProp);
  const allowedOps = allowedOpsForType(filterPropDto ? filterPropDto.type : null);
  const selectDb = (nextDataSourceId: string): void => {
    setError(null);
    errorSeqRef.current += 1;
    viewRef.current = { dsId: nextDataSourceId, filter: INIT_FILTER };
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
  const changeFilterProp = (filterProp: string): void => {
    const nextOps = allowedOpsForType(
      orderedProps.find((p) => p.name === filterProp)?.type ?? null,
    );
    const op = nextOps.includes(filter.op) ? filter.op : (nextOps[0] ?? 'eq');
    setFilter({ ...filter, filterProp, op });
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
      setRows([]);
      replaceDbUrlParam(created.dataSourceId);
      const ok = await runListRows(created.dataSourceId);
      if (mountedRef.current && ok) for (const f of createFields) f[2]('');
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
    const values: Record<string, string | number | boolean> = Object.create(null);
    for (const p of orderedProps) {
      const s = textDrafts.get(p.name) ?? '';
      const num = Number(s);
      if (p.type === 'title' && s === '') return setError(`Row ${p.name} must not be empty`);
      if (p.type === 'number' && s !== '' && !Number.isFinite(num))
        return setError(`Row ${p.name} must be a finite number`);
      if (p.type === 'checkbox') values[p.name] = cbDrafts.get(p.name) ?? false;
      else if (s !== '' || p.type === 'title') values[p.name] = p.type === 'number' ? num : s;
    }
    const dsId = selDb.dataSourceId;
    setRowPending(true);
    try {
      await api.addRow(dsId, values);
      if (!mountedRef.current || viewRef.current.dsId !== dsId) return;
      setTextDrafts(new Map());
      setCbDrafts(new Map());
      await runListRows(dsId, viewRef.current.filter);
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
  const sortNames = orderedProps
    .filter((p) => p.type === 'title' || p.type === 'text')
    .map((p) => p.name);
  const sortPropOptions = withEmpty('No sort', pairOf(sortNames));
  const busy = createPending || listDatabasesPending;
  const applyFilterSort = (): void => {
    if (selectedDs !== '') void runListRows(selectedDs, filter);
  };
  const patchFilter = (patch: Partial<FilterState>): void => setFilter((s) => ({ ...s, ...patch }));
  const setFilterOp = (op: string): void => patchFilter({ op });
  const setFilterSortProp = (sortProp: string): void => patchFilter({ sortProp });
  const setOrder = (o: string): void => patchFilter({ order: o === 'desc' ? 'desc' : 'asc' });
  const filterSelects = [
    ['filter-prop', 'Filter property', filter.filterProp, filterPropOptions, changeFilterProp],
    ['filter-op', 'Filter operator', filter.op, pairOf(allowedOps), setFilterOp],
    ['sort-prop', 'Sort property', filter.sortProp, sortPropOptions, setFilterSortProp],
    ['sort-order', 'Sort order', filter.order, ORDER_OPTIONS, setOrder],
  ] as const;
  return (
    <section aria-label="Databases">
      {error !== null ? h('div', { role: 'alert', 'data-testid': 'db-error' }, error) : null}
      {selectElement('database-select', 'Select database', selectedDs, dbOptions, selectDb)}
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
      {selDb !== undefined ? (
        <div>
          <form aria-label="Add row" onSubmit={(e) => void handleAddRow(e)}>
            {orderedProps.map((p) =>
              h('input', {
                key: p.name,
                'aria-label': `Row ${p.name}`,
                type: INPUT_TYPE[p.type],
                step: p.type === 'number' ? 'any' : undefined,
                ...(p.type === 'checkbox'
                  ? { checked: cbDrafts.get(p.name) ?? false }
                  : { value: textDrafts.get(p.name) ?? '' }),
                onChange: (e) => {
                  const el = e.currentTarget;
                  if (p.type === 'checkbox')
                    setCbDrafts((st) => new Map(st).set(p.name, el.checked));
                  else setTextDrafts((st) => new Map(st).set(p.name, el.value));
                },
              }),
            )}
            {h('button', { type: 'submit', disabled: rowPending }, 'Add row')}
          </form>
          <div>
            {filterSelects.map(([id, label, value, options, onChange]) =>
              selectElement(id, label, value, options, onChange),
            )}
            {h('input', {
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
