import { useEffect, useLayoutEffect, useRef } from 'react';
import type { KeyboardEvent, MouseEvent, ReactElement } from 'react';
import { ACTIONS_STOP, columnStop } from '../cell-grid.js';
import { moveColumnName } from '../column-order.js';
import type { ColumnMoveDirection } from '../column-order.js';
import {
  COLUMN_WIDTH_STEP,
  DEFAULT_COLUMN_WIDTH,
  MAX_COLUMN_WIDTH,
  MIN_COLUMN_WIDTH,
  resizeWidthBy,
} from '../view-tabs-model.js';

export interface ColumnHeadsProps {
  /** The head of the column in front of the names. */
  readonly leading?: ReactElement;
  readonly names: readonly string[];
  readonly busy: boolean;
  /** Without rows, Tab stops at the first button here instead of at a cell. */
  readonly hasTabStop: boolean;
  readonly onMove: (name: string, direction: ColumnMoveDirection) => void;
  widths?: Readonly<Record<string, number>> | undefined;
  onResize?: ((name: string, width: number) => void) | undefined;
}

const DIRECTIONS = [
  ['left', '←'],
  ['right', '→'],
] as const;

export function ColumnHeads({
  leading,
  names,
  busy,
  hasTabStop,
  onMove,
  widths,
  onResize,
}: ColumnHeadsProps): ReactElement {
  const headRef = useRef<HTMLTableSectionElement>(null);
  const usedRef = useRef<{ name: string; direction: ColumnMoveDirection } | null>(null);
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
    const used = usedRef.current;
    const head = headRef.current;
    if (busy || used === null || head === null) return;
    usedRef.current = null;
    const active = document.activeElement;
    if (active !== null && active !== document.body && !head.contains(active)) return;
    const buttons = [...head.querySelectorAll('button')].filter(
      (button) => button.dataset['moveColumn'] === used.name && !button.disabled,
    );
    const same = buttons.find((button) => button.dataset['direction'] === used.direction);
    (same ?? buttons[0])?.focus();
  }, [busy]);

  const isTabStop = (name: string, direction: ColumnMoveDirection): boolean =>
    hasTabStop && name === names[0] && direction === 'right';

  return (
    <thead ref={headRef}>
      <tr>
        {leading}
        {names.map((name) => (
          <th key={name} aria-label={name} data-stop={columnStop(name)} tabIndex={-1}>
            <span>{name}</span>
            {DIRECTIONS.map(([direction, arrow]) => (
              <button
                key={direction}
                type="button"
                aria-label={`Move column ${name} ${direction}`}
                data-move-column={name}
                data-direction={direction}
                tabIndex={isTabStop(name, direction) ? 0 : -1}
                disabled={busy || moveColumnName(names, name, direction) === null}
                onClick={() => {
                  usedRef.current = { name, direction };
                  onMove(name, direction);
                }}
              >
                {arrow}
              </button>
            ))}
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
        ))}
        <th data-stop={ACTIONS_STOP} tabIndex={-1}>
          Actions
        </th>
      </tr>
    </thead>
  );
}
