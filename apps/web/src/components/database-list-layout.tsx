import type { ReactElement } from 'react';
import type { DatabaseRowDto } from '../database-client.js';
import { listItemForRow } from '../view-tabs-model.js';
import type { NamedColumn } from '../view-tabs-model.js';
import { OptionLabels } from './option-labels.js';

interface DatabaseListLayoutProps {
  rows: readonly DatabaseRowDto[];
  columns: readonly NamedColumn[];
  notice: string | null;
  onOpen: ((row: DatabaseRowDto) => void) | null;
}

/** List layout: one line per row; row opening and the side panel are shared with the grid. */
export function DatabaseListLayout({ rows, columns, notice, onOpen }: DatabaseListLayoutProps) {
  const titleName = columns.find((column) => column.type === 'title')?.name;

  return (
    <>
      <ul className="nn-view-list" aria-label="List view" data-testid="database-view-list">
        {rows.map((row) => {
          const item = listItemForRow(row, columns, titleName);
          return (
            <li
              key={row.id}
              className="nn-view-list-item"
              data-testid="view-list-item"
              data-row-id={row.id}
            >
              <button
                type="button"
                className="nn-view-list-line"
                data-testid="view-list-line"
                disabled={onOpen === null}
                onClick={() => onOpen?.(row)}
              >
                <span className="nn-view-list-title">{item.title || 'Untitled'}</span>
                <span className="nn-view-list-values">
                  {item.values.map((value) => (
                    <span
                      key={value.column}
                      className="nn-view-list-value"
                      data-testid="view-list-value"
                      data-column={value.column}
                    >
                      {value.labels === undefined || value.labels.length === 0 ? (
                        value.text
                      ) : (
                        <OptionLabels labels={value.labels} />
                      )}
                    </span>
                  ))}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {notice !== null ? <p className="nn-muted">{notice}</p> : null}
    </>
  );
}
