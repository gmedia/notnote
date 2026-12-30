import type { ReactElement } from 'react';
import { groupRowsForBoard } from '../board-model.js';
import type { BoardRowLike } from '../board-model.js';

export type BoardStatus = 'loading' | 'ready' | 'error';

export interface DatabaseBoardProps {
  readonly rows: readonly BoardRowLike[];
  readonly status: BoardStatus;
  readonly error: string | null;
  readonly groupNames: readonly string[];
  readonly groupBy: string;
  readonly titleName: string | undefined;
  readonly onGroupBy: (name: string) => void;
  readonly onRefresh: () => void;
}

const STATUS_TEXT = { loading: 'Loading board...', ready: 'Ready', error: 'Error' } as const;

function cardTitle(row: BoardRowLike, titleName: string | undefined): string {
  return titleName === undefined ? '' : String(row.values[titleName] ?? '');
}

export function DatabaseBoard(props: DatabaseBoardProps): ReactElement {
  const { rows, status, error, groupNames, groupBy } = props;
  return (
    <div data-testid="database-board">
      <label>
        Group by{' '}
        <select
          data-testid="board-group-select"
          aria-label="Board group property"
          value={groupBy}
          onChange={(e) => props.onGroupBy(e.currentTarget.value)}
        >
          {groupNames.length > 0 ? (
            groupNames.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))
          ) : (
            <option value="">None (ungrouped)</option>
          )}
        </select>
      </label>
      <button type="button" data-testid="board-refresh-button" onClick={props.onRefresh}>
        Refresh board
      </button>
      <div data-testid="board-status" data-state={status} role="status">
        {STATUS_TEXT[status]}
      </div>
      {status === 'error' && error !== null ? (
        <div role="alert" data-testid="board-error">
          {error}
        </div>
      ) : null}
      {groupNames.length === 0 ? <p>No text or select property to group by</p> : null}
      <div data-testid="board-total-count">{rows.length}</div>
      <div data-testid="board-columns" role="list">
        {groupRowsForBoard(rows, groupBy).map((col) => (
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
                {cardTitle(row, props.titleName)}
              </div>
            ))}
          </section>
        ))}
      </div>
    </div>
  );
}
