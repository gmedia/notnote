import type { ReactElement } from 'react';
import type {
  DatabaseClient,
  DatabaseType,
  DatabaseItemDto,
  DatabasePropertyDto,
  RowFilterParams,
} from '../database-client.js';
import { operatorNeedsValue } from '../filter-operators.js';
import { relationConfigOf } from '../relation-model.js';
import { FilterValueInput } from './filter-value-input.js';
import { selectElement } from './panel-select.js';
import { RelationFilterInput } from './relation-filter-input.js';

export type DatabaseFilterState = Required<RowFilterParams>;
export type FilterSelectOptions = readonly (readonly [string, string])[];

export interface DatabaseFilterControlsProps {
  readonly filter: DatabaseFilterState;
  readonly filterPropOptions: FilterSelectOptions;
  readonly filterOpOptions: FilterSelectOptions;
  readonly sortPropOptions: FilterSelectOptions;
  readonly orderOptions: FilterSelectOptions;
  readonly filterType: DatabaseType;
  readonly filterColumn: DatabasePropertyDto | undefined;
  readonly client: Pick<DatabaseClient, 'listRowsPage'>;
  readonly databases: readonly DatabaseItemDto[];
  readonly controlsDisabled: boolean;
  readonly locked: boolean;
  readonly rowsCount: number;
  readonly hasMore: boolean;
  readonly onFilterPropChange: (value: string) => void;
  readonly onFilterOpChange: (value: string) => void;
  readonly onFilterValueChange: (value: string) => void;
  readonly onSortPropChange: (value: string) => void;
  readonly onSortOrderChange: (value: string) => void;
  readonly onApply: () => void;
}

export function DatabaseFilterControls(props: DatabaseFilterControlsProps): ReactElement {
  const { filter, controlsDisabled, locked } = props;
  const relationTarget =
    props.filterType === 'relation' && filter.op === 'contains'
      ? relationConfigOf(props.filterColumn?.config)?.dataSourceId
      : undefined;
  const filterSelects = [
    [
      'filter-prop',
      'Filter property',
      filter.filterProp,
      props.filterPropOptions,
      props.onFilterPropChange,
    ],
    ['filter-op', 'Filter operator', filter.op, props.filterOpOptions, props.onFilterOpChange],
    ['sort-prop', 'Sort property', filter.sortProp, props.sortPropOptions, props.onSortPropChange],
    ['sort-order', 'Sort order', filter.order, props.orderOptions, props.onSortOrderChange],
  ] as const;
  return (
    <div>
      {filterSelects.map(([id, label, value, options, onChange]) =>
        selectElement(id, label, value, options, onChange, controlsDisabled),
      )}
      {relationTarget === undefined ? (
        <FilterValueInput
          id="filter-value"
          type={props.filterType}
          op={filter.op}
          value={filter.value}
          label="Filter value"
          disabled={controlsDisabled || !operatorNeedsValue(filter.op)}
          onChange={props.onFilterValueChange}
        />
      ) : (
        <RelationFilterInput
          client={props.client}
          targetDataSourceId={relationTarget}
          databases={props.databases}
          id="filter-value"
          label="Filter value"
          value={filter.value}
          disabled={controlsDisabled || !operatorNeedsValue(filter.op)}
          onChange={props.onFilterValueChange}
        />
      )}
      <button type="button" disabled={controlsDisabled || locked} onClick={props.onApply}>
        Apply filter and sort
      </button>
      <div data-testid="db-rows-count">{props.rowsCount}</div>
      {props.hasMore ? <span data-testid="db-rows-more">More rows are available</span> : null}
    </div>
  );
}
