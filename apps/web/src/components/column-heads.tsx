import { useEffect, useLayoutEffect, useRef } from 'react';
import type { KeyboardEvent, MouseEvent, ReactElement } from 'react';
import { ACTIONS_STOP, columnStop } from '../cell-grid.js';
import type { DatabasePropertyDto } from '../database-client.js';
import {
  COLUMN_WIDTH_STEP,
  DEFAULT_COLUMN_WIDTH,
  MAX_COLUMN_WIDTH,
  MIN_COLUMN_WIDTH,
  resizeWidthBy,
} from '../view-tabs-model.js';
import { ColumnMenu } from './column-menu.js';
import type { ColumnMenuActions } from './column-menu.js';

export interface ColumnHeadsProps {
  /** The head of the column in front of the names. */
  readonly leading?: ReactElement;
  readonly columns: readonly DatabasePropertyDto[];
  readonly busy: boolean;
  /** Without rows, Tab stops at the first button here instead of at a cell. */
  readonly hasTabStop: boolean;
  readonly actions: ColumnMenuActions;
  widths?: Readonly<Record<string, number>> | undefined;
  onResize?: ((name: string, width: number) => void) | undefined;
}

export function ColumnHeads({
  leading,
  columns,
  busy,
  hasTabStop,
  actions,
  widths,
  onResize,
}: ColumnHeadsProps): ReactElement {
  const headRef = useRef<HTMLTableSectionElement>(null);
  const movedNameRef = useRef<string | null>(null);
  const onResizeRef = useRef(onResize);
  onResizeRef.current = onResize;
  const stopDragRef = useRef<(() => void) | null>(null);

  useEffect(() => () => stopDragRef.current?.(), []);

  const startDrag = (event: MouseEvent<HTMLElement>, name: string) => {
    if (event.button !== 0 || onResize === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    const startX = event.clientX;
    const startWidth =
      widths?.[name] ??
      event.currentTarget.closest('th')?.getBoundingClientRect().width ??
      DEFAULT_COLUMN_WIDTH;
    const onMove = (move: globalThis.MouseEvent) =>
      onResizeRef.current?.(name, resizeWidthBy(startWidth, move.clientX - startX));
    const cleanup = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', cleanup);
      stopDragRef.current = null;
    };
    stopDragRef.current?.();
    stopDragRef.current = cleanup;
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', cleanup);
  };

  const resizeKey = (event: KeyboardEvent<HTMLElement>, name: string) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    event.stopPropagation();
    const step = (event.key === 'ArrowRight' ? 1 : -1) * COLUMN_WIDTH_STEP;
    const currentWidth =
      widths?.[name] ??
      event.currentTarget.closest('th')?.getBoundingClientRect().width ??
      DEFAULT_COLUMN_WIDTH;
    onResizeRef.current?.(name, resizeWidthBy(currentWidth, step));
  };

  useLayoutEffect(() => {
    const name = movedNameRef.current;
    const head = headRef.current;
    if (busy || name === null || head === null) return;
    movedNameRef.current = null;
    const active = document.activeElement;
    if (active !== null && active !== document.body && !head.contains(active)) return;
    const buttons = [...head.querySelectorAll<HTMLButtonElement>('button[data-column-menu]')];
    const target = buttons.find(
      (button) => button.dataset['columnMenu'] === name && !button.disabled,
    );
    target?.focus();
  }, [busy]);

  const menuActions: ColumnMenuActions = {
    ...actions,
    onMove: (name, direction) => {
      movedNameRef.current = name;
      actions.onMove(name, direction);
    },
  };

  return (
    <thead ref={headRef}>
      <tr>
        {leading}
        {columns.map((column, index) => {
          const name = column.name;
          return (
            <th key={name} aria-label={name} data-stop={columnStop(name)} tabIndex={-1}>
              <span>{name}</span>
              <ColumnMenu
                column={column}
                index={index}
                count={columns.length}
                busy={busy}
                tabIndex={hasTabStop && index === 0 ? 0 : -1}
                actions={menuActions}
              />
              {onResize === undefined ? null : (
                <div
                  role="separator"
                  aria-label={`Resize column ${name}`}
                  aria-orientation="vertical"
                  aria-valuemin={MIN_COLUMN_WIDTH}
                  aria-valuemax={MAX_COLUMN_WIDTH}
                  aria-valuenow={widths?.[name] ?? DEFAULT_COLUMN_WIDTH}
                  className="nn-col-resize"
                  title="Drag, or press Left and Right arrow keys"
                  data-resize-column={name}
                  tabIndex={-1}
                  onMouseDown={(event) => startDrag(event, name)}
                  onKeyDown={(event) => resizeKey(event, name)}
                >
                  ↔
                </div>
              )}
            </th>
          );
        })}
        <th data-stop={ACTIONS_STOP} tabIndex={-1}>
          Actions
        </th>
      </tr>
    </thead>
  );
}
