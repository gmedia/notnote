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
const INIT_FILTER: FilterState = {
  filterProp: '',
  op: 'eq',
  value: '',
  sortProp: '',
  order: 'asc',
};
const INPUT_TYPE = { title: 'text', text: 'text', number: 'number', checkbox: 'checkbox' } as const;
const ORDER_OPTIONS: OptionPair[] = [
  ['asc', 'asc'],
  ['desc', 'desc'],
];

function allowedOpsForType(type: DatabasePropertyDto['type'] | null): readonly string[] {
  if (type === 'number') return ['eq', 'gt', 'lt'];
  if (type === 'checkbox') return ['eq'];
  return ['eq', 'contains'];
}

const pairOf = (vals: readonly string[]): OptionPair[] => vals.map((v) => [v, v] as const);

function selectElement(
  id: string,
  label: string,
  value: string,
  options: OptionPair[],
  onChange: (v: string) => void,
): ReactElement {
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

function replaceDbUrlParam(dataSourceId: string): void {
  if (typeof window === 'undefined') return;
  const url = new URL(window.location.href);
  if (dataSourceId !== '') url.searchParams.set('db', dataSourceId);
  else url.searchParams.delete('db');
  window.history.replaceState(null, '', url.toString());
}

export function DatabasePanel({ workspaceId, subject }: Props): ReactElement {
  const client = useMemo(
    () => createDatabaseClient({ workspaceId, subject }),
    [workspaceId, subject],
  );
  const [databases, setDatabases] = useState<readonly DatabaseItemDto[]>([]);
  const [selectedDataSourceId, setSelectedDataSourceId] = useState('');
  const [rows, setRows] = useState<readonly DatabaseRowDto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [listDatabasesPending, setListDatabasesPending] = useState(true);
  const [createPending, setCreatePending] = useState(false);
  const [rowPending, setRowPending] = useState(false);
  const [dbTitle, setDbTitle] = useState('');
  const [textPropName, setTextPropName] = useState('');
  const [numberPropName, setNumberPropName] = useState('');
  const [checkboxPropName, setCheckboxPropName] = useState('');
  const [textDrafts, setTextDrafts] = useState<Record<string, string>>({});
  const [checkboxDrafts, setCheckboxDrafts] = useState<Record<string, boolean>>({});
  const [filter, setFilter] = useState<FilterState>(INIT_FILTER);
  const mountedRef = useRef(true);
  const rowsSeqRef = useRef(0);
  const runListRows = async (dataSourceId: string, params?: RowFilterParams): Promise<boolean> => {
    const seq = ++rowsSeqRef.current;
    setError(null);
    try {
      const loaded = await client.listRows(dataSourceId, params);
      if (!mountedRef.current || seq !== rowsSeqRef.current) return false;
      setRows(loaded);
      setError(null);
      return true;
    } catch (err) {
      if (!mountedRef.current || seq !== rowsSeqRef.current) return false;
      setRows([]);
      setError(formatRequestError(err));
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
        const dbs = await client.listDatabases();
        if (cancelled) return;
        setDatabases(dbs);
        const search = typeof window === 'undefined' ? '' : window.location.search;
        const match = dbs.find((d) => d.dataSourceId === new URLSearchParams(search).get('db'));
        if (match === undefined) return;
        setSelectedDataSourceId(match.dataSourceId);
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
  }, [client]);
  const resetViewControls = (): void => {
    setTextDrafts({});
    setCheckboxDrafts({});
    setFilter(INIT_FILTER);
  };
  const selectedDatabase = databases.find((d) => d.dataSourceId === selectedDataSourceId);
  const orderedProps = [...(selectedDatabase?.properties ?? [])].sort(
    (a, b) => a.position - b.position,
  );
  const filterPropDto = orderedProps.find((p) => p.name === filter.filterProp);
  const allowedOps = allowedOpsForType(filterPropDto ? filterPropDto.type : null);
  const handleSelectDatabase = (nextDataSourceId: string): void => {
    setError(null);
    setSelectedDataSourceId(nextDataSourceId);
    replaceDbUrlParam(nextDataSourceId);
    resetViewControls();
    setRows([]);
    if (nextDataSourceId === '') {
      rowsSeqRef.current += 1;
      return;
    }
    void runListRows(nextDataSourceId);
  };
  const handleFilterPropChange = (filterProp: string): void => {
    const nextProp = orderedProps.find((p) => p.name === filterProp);
    const nextOps = allowedOpsForType(nextProp ? nextProp.type : null);
    const op = nextOps.includes(filter.op) ? filter.op : (nextOps[0] ?? 'eq');
    setFilter({ ...filter, filterProp, op });
  };
  const handleCreateDatabase = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (createPending) return;
    setError(null);
    setCreatePending(true);
    const names = { text: textPropName, number: numberPropName, checkbox: checkboxPropName };
    try {
      const created = await client.createDatabase(buildCreateDatabaseInput(dbTitle, names));
      if (!mountedRef.current) return;
      const dbs = await client.listDatabases();
      if (!mountedRef.current) return;
      setDatabases(dbs);
      setSelectedDataSourceId(created.dataSourceId);
      resetViewControls();
      setRows([]);
      replaceDbUrlParam(created.dataSourceId);
      const ok = await runListRows(created.dataSourceId);
      if (mountedRef.current && ok) {
        for (const reset of [setDbTitle, setTextPropName, setNumberPropName, setCheckboxPropName]) {
          reset('');
        }
        setError(null);
      }
    } catch (err) {
      if (mountedRef.current) setError(formatRequestError(err));
    } finally {
      if (mountedRef.current) setCreatePending(false);
    }
  };
  const handleAddRow = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    setError(null);
    if (selectedDatabase === undefined || rowPending) return;
    const values: Record<string, string | number | boolean> = {};
    for (const p of orderedProps) {
      const s = textDrafts[p.name] ?? '';
      const num = Number(s);
      if (p.type === 'title' && s === '') {
        setError(`Row ${p.name} must not be empty`);
        return;
      }
      if (p.type === 'number' && s !== '' && !Number.isFinite(num)) {
        setError(`Row ${p.name} must be a finite number`);
        return;
      }
      if (p.type === 'checkbox') values[p.name] = checkboxDrafts[p.name] ?? false;
      else if (s !== '' || p.type === 'title') values[p.name] = p.type === 'number' ? num : s;
    }
    const dsId = selectedDatabase.dataSourceId;
    setRowPending(true);
    try {
      await client.addRow(dsId, values);
      if (!mountedRef.current) return;
      setTextDrafts({});
      setCheckboxDrafts({});
      await runListRows(dsId, filter);
    } catch (err) {
      if (mountedRef.current) setError(formatRequestError(err));
    } finally {
      if (mountedRef.current) setRowPending(false);
    }
  };
  const createFields = [
    ['New database title', dbTitle, setDbTitle],
    ['Text property name', textPropName, setTextPropName],
    ['Number property name', numberPropName, setNumberPropName],
    ['Checkbox property name', checkboxPropName, setCheckboxPropName],
  ] as const;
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
    if (selectedDataSourceId !== '') void runListRows(selectedDataSourceId, filter);
  };
  const patchFilter = (patch: Partial<FilterState>): void => setFilter((s) => ({ ...s, ...patch }));
  const setFilterOp = (op: string): void => patchFilter({ op });
  const setFilterSortProp = (sortProp: string): void => patchFilter({ sortProp });
  const setFilterOrder = (order: string): void =>
    patchFilter({ order: order === 'desc' ? 'desc' : 'asc' });
  const filterSelects = [
    [
      'filter-prop',
      'Filter property',
      filter.filterProp,
      filterPropOptions,
      handleFilterPropChange,
    ],
    ['filter-op', 'Filter operator', filter.op, pairOf(allowedOps), setFilterOp],
    ['sort-prop', 'Sort property', filter.sortProp, sortPropOptions, setFilterSortProp],
    ['sort-order', 'Sort order', filter.order, ORDER_OPTIONS, setFilterOrder],
  ] as const;
  return (
    <section aria-label="Databases">
      {error !== null ? h('div', { role: 'alert', 'data-testid': 'db-error' }, error) : null}
      {selectElement(
        'database-select',
        'Select database',
        selectedDataSourceId,
        dbOptions,
        handleSelectDatabase,
      )}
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
      {selectedDatabase !== undefined ? (
        <div>
          <form aria-label="Add row" onSubmit={(e) => void handleAddRow(e)}>
            {orderedProps.map((prop) =>
              h('input', {
                key: prop.name,
                'aria-label': `Row ${prop.name}`,
                type: INPUT_TYPE[prop.type],
                step: prop.type === 'number' ? 'any' : undefined,
                ...(prop.type === 'checkbox'
                  ? { checked: checkboxDrafts[prop.name] ?? false }
                  : { value: textDrafts[prop.name] ?? '' }),
                onChange: (e: FormEvent<HTMLInputElement>) => {
                  const el = e.currentTarget;
                  if (prop.type === 'checkbox')
                    setCheckboxDrafts((st) => ({ ...st, [prop.name]: el.checked }));
                  else setTextDrafts((st) => ({ ...st, [prop.name]: el.value }));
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
              {rows.map((row) =>
                h(
                  'tr',
                  { key: row.id, 'data-row-id': row.id },
                  orderedProps.map((p) =>
                    h(
                      'td',
                      { key: p.name, 'data-column': p.name },
                      renderCellValue(row.values[p.name]),
                    ),
                  ),
                ),
              )}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}
