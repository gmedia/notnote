import type {
  CSSProperties,
  KeyboardEvent as ReactKeyboardEvent,
  ReactElement,
  ReactNode,
  RefObject,
} from 'react';
import { BOARD_DRAG_INSTRUCTIONS } from '../board-interaction.js';
import type { BoardDragEvent } from '../board-interaction.js';
import type { DatabaseRowDto } from '../database-client.js';
import { BoardCard } from './board-card.js';
import type { BoardCardItemView } from './board-card.js';
import { Icon } from './icons.js';

export type BoardStatus = 'loading' | 'ready' | 'error';

export interface DatabaseBoardColumnView {
  readonly key: string;
  readonly label: string;
  readonly rows: readonly DatabaseRowDto[];
  readonly collapsed: boolean;
}

export interface DatabaseBoardProps {
  readonly rootRef: RefObject<HTMLDivElement | null>;
  readonly rowsCount: number;
  readonly status: BoardStatus;
  readonly error: string | null;
  readonly groupNames: readonly string[];
  readonly groupBy: string;
  readonly onGroupBy: (name: string) => void;
  readonly onRefresh: () => void;
  readonly columns: readonly DatabaseBoardColumnView[];
  readonly cardItem: (row: DatabaseRowDto) => BoardCardItemView;
  readonly originKeyOf: (row: DatabaseRowDto) => string;
  readonly pickedRowId: string | null;
  readonly draggingRowId: string | null;
  readonly dropTargetKey: string | null;
  readonly editingRowId: string | null;
  readonly draft: string;
  readonly addDisabled: boolean;
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  readonly moreError: string | null;
  readonly announcement: string;
  readonly notices?: ReactNode;
  readonly onToggleColumn: (key: string) => void;
  readonly onNewInColumn: (key: string) => void;
  readonly onLoadMore: () => void;
  readonly onOpenRow: (row: DatabaseRowDto) => void;
  readonly onDraftChange: (value: string) => void;
  readonly onCommitTitle: (fromKeyboard: boolean) => void;
  readonly onDragEvent: (event: BoardDragEvent) => void;
  readonly onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
}

const STATUS_TEXT = { loading: 'Loading board...', ready: 'Ready', error: 'Error' } as const;

const VISUALLY_HIDDEN: CSSProperties = {
  position: 'absolute',
  width: 1,
  height: 1,
  margin: 0,
  overflow: 'hidden',
  clipPath: 'inset(50%)',
  whiteSpace: 'nowrap',
};

export function DatabaseBoard(props: DatabaseBoardProps): ReactElement {
  const { status, error, groupNames, groupBy } = props;
  const helpId = 'board-keyboard-help';
  return (
    <div data-testid="database-board" ref={props.rootRef}>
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
      {props.notices}
      <p id={helpId} style={VISUALLY_HIDDEN}>
        {BOARD_DRAG_INSTRUCTIONS}
      </p>
      <p style={VISUALLY_HIDDEN} role="status" data-testid="board-live-region">
        {props.announcement}
      </p>
      {groupNames.length === 0 ? <p>No text or select property to group by</p> : null}
      <div data-testid="board-total-count">{props.rowsCount}</div>
      <div data-testid="board-columns" role="list" onKeyDown={props.onKeyDown}>
        {props.columns.map((col) => {
          const cardsId = `board-cards-${col.key === '__ungrouped__' ? 'ungrouped' : encodeURIComponent(col.key)}`;
          return (
            <section
              key={col.key}
              role="listitem"
              data-testid="board-column"
              data-column-label={col.label}
              data-column-key={col.key}
              data-drop-target={props.dropTargetKey === col.key ? 'true' : 'false'}
              aria-label={'Board column ' + col.label}
              onDragOver={(event) => {
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
                props.onDragEvent({ type: 'drag-over', columnKey: col.key });
              }}
              onDrop={(event) => {
                event.preventDefault();
                event.stopPropagation();
                const draggedId = event.dataTransfer.getData('text/plain');
                props.onDragEvent(
                  draggedId === ''
                    ? { type: 'drop', columnKey: col.key }
                    : { type: 'drop', columnKey: col.key, rowId: draggedId },
                );
              }}
            >
              <div className="nn-board-column-head">
                <button
                  type="button"
                  className="nn-icon-button nn-board-collapse"
                  data-testid="board-column-toggle"
                  aria-expanded={!col.collapsed}
                  aria-controls={cardsId}
                  aria-label={
                    col.collapsed ? `Expand column ${col.label}` : `Collapse column ${col.label}`
                  }
                  onClick={() => props.onToggleColumn(col.key)}
                >
                  <Icon name={col.collapsed ? 'chevronRight' : 'chevronDown'} />
                </button>
                <h3>{col.label}</h3>
                <span data-testid="board-column-count">{col.rows.length}</span>
              </div>
              <div id={cardsId} className="nn-board-cards" hidden={col.collapsed}>
                {col.rows.map((row) => (
                  <BoardCard
                    key={row.id}
                    row={row}
                    item={props.cardItem(row)}
                    originKey={props.originKeyOf(row)}
                    helpId={helpId}
                    picked={props.pickedRowId === row.id}
                    dragging={props.draggingRowId === row.id}
                    editing={props.editingRowId === row.id}
                    draft={props.editingRowId === row.id ? props.draft : ''}
                    onDraftChange={props.onDraftChange}
                    onCommitTitle={props.onCommitTitle}
                    onOpenRow={props.onOpenRow}
                    onDragEvent={props.onDragEvent}
                  />
                ))}
              </div>
              <button
                type="button"
                className="nn-quiet-button nn-board-new"
                data-testid="board-column-new"
                disabled={props.addDisabled}
                onClick={() => props.onNewInColumn(col.key)}
              >
                New
              </button>
            </section>
          );
        })}
      </div>
      {props.hasMore || props.moreError !== null ? (
        <div className="nn-board-more">
          {props.hasMore ? (
            <>
              <span data-testid="board-rows-more">More rows are available</span>
              <button
                type="button"
                data-testid="board-load-more"
                disabled={props.loadingMore}
                onClick={props.onLoadMore}
              >
                {props.loadingMore ? 'Loading...' : 'Load more rows'}
              </button>
            </>
          ) : null}
          {props.moreError !== null ? (
            <div role="alert" data-testid="board-load-more-error">
              {props.moreError}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
