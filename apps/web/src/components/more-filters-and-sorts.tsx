import { useState } from 'react';
import type { ReactElement } from 'react';
import { describeConfig } from '../active-view.js';
import type {
  DatabaseClient,
  DatabaseItemDto,
  DatabasePropertyDto,
  DatabaseViewConfigDto,
} from '../database-client.js';
import {
  filterOperatorLabel,
  filterOperatorsFor,
  operatorNeedsValue,
} from '../filter-operators.js';
import {
  MAX_FILTER_LINES,
  MAX_SORT_LINES,
  NEW_FILTER_LINE,
  NEW_SORT_LINE,
  changeFilterLineColumn,
  linesToViewConfig,
  moveLineUp,
  sortLineColumns,
} from '../view-lines.js';
import { relationConfigOf } from '../relation-model.js';
import type { FilterLine, ViewLines } from '../view-lines.js';
import { FilterValueInput } from './filter-value-input.js';
import { RelationFilterInput } from './relation-filter-input.js';

export interface MoreFiltersAndSortsProps {
  readonly columns: readonly DatabasePropertyDto[];
  readonly lines: ViewLines;
  /** The lines that the rows on screen were loaded with. A saved view has its own status. */
  readonly active: DatabaseViewConfigDto | undefined;
  /** False while a saved view is active that the lines cannot show. */
  readonly editable: boolean;
  /** Set while a column is changed, because a request with the old name would fail. */
  readonly locked: boolean;
  readonly onChange: (lines: ViewLines) => void;
  readonly onApply: (config: DatabaseViewConfigDto) => void;
  readonly onClear: () => void;
  readonly client?: Pick<DatabaseClient, 'listRowsPage'> | undefined;
  readonly databases?: readonly DatabaseItemDto[] | undefined;
}

interface ColumnSelectProps {
  readonly label: string;
  readonly names: readonly string[];
  readonly value: string;
  readonly onChange: (name: string) => void;
}

function ColumnSelect({ label, names, value, onChange }: ColumnSelectProps): ReactElement {
  return (
    <select
      aria-label={label}
      value={value}
      onChange={(event) => onChange(event.currentTarget.value)}
    >
      <option value="">Select a column</option>
      {names.map((name) => (
        <option key={name} value={name}>
          {name}
        </option>
      ))}
    </select>
  );
}

const replaceAt = <T,>(items: readonly T[], index: number, item: T): readonly T[] =>
  items.map((other, i) => (i === index ? item : other));
const removeAt = <T,>(items: readonly T[], index: number): readonly T[] =>
  items.filter((_, i) => i !== index);

/** Mount it with a key per database, workspace and user, so no error reaches another one. */
export function MoreFiltersAndSorts({
  columns,
  lines,
  active,
  editable,
  locked,
  onChange,
  onApply,
  onClear,
  client,
  databases,
}: MoreFiltersAndSortsProps): ReactElement {
  const [error, setError] = useState<string | null>(null);
  const { filters, sorts } = lines;
  const filterable = columns.filter((column) => filterOperatorsFor(column.type).length > 0);

  const change = (patch: Partial<ViewLines>): void => {
    setError(null);
    onChange({ ...lines, ...patch });
  };
  const changeFilter = (index: number, line: FilterLine): void =>
    change({ filters: replaceAt(filters, index, line) });

  const handleApply = (): void => {
    const typed = linesToViewConfig(lines, columns);
    setError(typed.ok ? null : typed.message);
    if (typed.ok) onApply(typed.config);
  };
  const handleClear = (): void => {
    setError(null);
    onClear();
  };

  const filterRow = (line: FilterLine, index: number): ReactElement => {
    const column = columns.find((item) => item.name === line.prop);
    const type = column?.type ?? 'text';
    const name = `filter ${index + 1}`;
    const relationTarget =
      type === 'relation' && line.op === 'contains' && column !== undefined
        ? relationConfigOf(column.config)?.dataSourceId
        : undefined;
    return (
      <div key={index} data-testid="filter-line">
        <ColumnSelect
          label={`Column of ${name}`}
          names={filterable.map((item) => item.name)}
          value={line.prop}
          onChange={(prop) => changeFilter(index, changeFilterLineColumn(line, prop, columns))}
        />
        <select
          aria-label={`Operator of ${name}`}
          value={line.op}
          onChange={(event) => changeFilter(index, { ...line, op: event.currentTarget.value })}
        >
          {filterOperatorsFor(type).map((op) => (
            <option key={op} value={op}>
              {filterOperatorLabel(op)}
            </option>
          ))}
        </select>
        {relationTarget !== undefined && client !== undefined && databases !== undefined ? (
          <RelationFilterInput
            client={client}
            targetDataSourceId={relationTarget}
            databases={databases}
            value={line.value}
            label={`Value of ${name}`}
            disabled={!operatorNeedsValue(line.op)}
            onChange={(value) => changeFilter(index, { ...line, value })}
          />
        ) : (
          <FilterValueInput
            type={type}
            value={line.value}
            label={`Value of ${name}`}
            op={line.op}
            disabled={!operatorNeedsValue(line.op)}
            onChange={(value) => changeFilter(index, { ...line, value })}
          />
        )}
        <button type="button" onClick={() => change({ filters: removeAt(filters, index) })}>
          {`Remove ${name}`}
        </button>
      </div>
    );
  };

  const sortRow = (line: ViewLines['sorts'][number], index: number): ReactElement => {
    const name = `sort ${index + 1}`;
    return (
      <div key={index} data-testid="sort-line">
        <ColumnSelect
          label={`Column of ${name}`}
          names={sortLineColumns(columns)}
          value={line.prop}
          onChange={(prop) => change({ sorts: replaceAt(sorts, index, { ...line, prop }) })}
        />
        <select
          aria-label={`Direction of ${name}`}
          value={line.order}
          onChange={(event) => {
            const order = event.currentTarget.value === 'desc' ? 'desc' : 'asc';
            change({ sorts: replaceAt(sorts, index, { ...line, order }) });
          }}
        >
          <option value="asc">asc</option>
          <option value="desc">desc</option>
        </select>
        <button
          type="button"
          disabled={index === 0}
          onClick={() => change({ sorts: moveLineUp(sorts, index) })}
        >
          {`Move ${name} up`}
        </button>
        <button type="button" onClick={() => change({ sorts: removeAt(sorts, index) })}>
          {`Remove ${name}`}
        </button>
      </div>
    );
  };

  return (
    <fieldset disabled={!editable}>
      <legend>More filters and sorts</legend>
      {active !== undefined ? (
        <div role="status" data-testid="active-lines-status">
          {`These lines are active. ${describeConfig(active, columns)}`}
        </div>
      ) : null}
      {filters.map(filterRow)}
      {sorts.map(sortRow)}
      <button
        type="button"
        disabled={filters.length >= MAX_FILTER_LINES}
        onClick={() => change({ filters: [...filters, NEW_FILTER_LINE] })}
      >
        Add filter
      </button>
      <button
        type="button"
        disabled={sorts.length >= MAX_SORT_LINES}
        onClick={() => change({ sorts: [...sorts, NEW_SORT_LINE] })}
      >
        Add sort
      </button>
      <button type="button" disabled={locked} onClick={handleApply}>
        Apply
      </button>
      <button type="button" disabled={locked} onClick={handleClear}>
        Clear
      </button>
      {error !== null ? (
        <div role="alert" data-testid="lines-error">
          {error}
        </div>
      ) : null}
    </fieldset>
  );
}
