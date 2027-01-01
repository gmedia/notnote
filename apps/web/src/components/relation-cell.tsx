import type { ReactElement } from 'react';
import type { DatabasePropertyConfigDto } from '../database-client.js';
import { relationConfigOf, relationLinkTitle, relationValueOf } from '../relation-model.js';

export interface RelationCellProps {
  readonly value: unknown;
  readonly config?: DatabasePropertyConfigDto | undefined;
  readonly onOpen?: ((dataSourceId: string, rowId: string) => void) | undefined;
}

/** Linked row titles as labels. A click opens the row; hidden links are only counted. */
export function RelationCell({ value, config, onOpen }: RelationCellProps): ReactElement {
  const relation = relationValueOf(value);
  const targetId = relationConfigOf(config)?.dataSourceId;
  const hidden = relation.hiddenCount;
  const hiddenTitle = `${hidden} linked ${hidden === 1 ? 'row' : 'rows'} you cannot see`;
  return (
    <span className="nn-relation-cell">
      {relation.items.map((item) => {
        const title = relationLinkTitle(item);
        if (onOpen === undefined || targetId === undefined) {
          return (
            <span key={item.rowId} className="nn-relation-label">
              {title}
            </span>
          );
        }
        return (
          <button
            key={item.rowId}
            type="button"
            className="nn-relation-label"
            data-relation-row={item.rowId}
            title={`Open ${title}`}
            onClick={() => onOpen(targetId, item.rowId)}
          >
            {title}
          </button>
        );
      })}
      {hidden > 0 ? (
        <span className="nn-relation-hidden" data-testid="relation-hidden" title={hiddenTitle}>
          {`+${hidden} hidden`}
        </span>
      ) : null}
    </span>
  );
}
