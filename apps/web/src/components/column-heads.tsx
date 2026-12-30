import { useLayoutEffect, useRef } from 'react';
import type { ReactElement } from 'react';
import { ACTIONS_STOP, columnStop } from '../cell-grid.js';
import { moveColumnName } from '../column-order.js';
import type { ColumnMoveDirection } from '../column-order.js';

export interface ColumnHeadsProps {
  /** The head of the column in front of the names. */
  readonly leading?: ReactElement;
  readonly names: readonly string[];
  readonly busy: boolean;
  /** Without rows, Tab stops at the first button here instead of at a cell. */
  readonly hasTabStop: boolean;
  readonly onMove: (name: string, direction: ColumnMoveDirection) => void;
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
}: ColumnHeadsProps): ReactElement {
  const headRef = useRef<HTMLTableSectionElement>(null);
  const usedRef = useRef<{ name: string; direction: ColumnMoveDirection } | null>(null);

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
          </th>
        ))}
        <th data-stop={ACTIONS_STOP} tabIndex={-1}>
          Actions
        </th>
      </tr>
    </thead>
  );
}
