import { useLayoutEffect, useRef } from 'react';
import type { ReactElement } from 'react';
import { moveColumnName } from '../column-order.js';
import type { ColumnMoveDirection } from '../column-order.js';

export interface ColumnHeadsProps {
  /** The head of the column in front of the names. */
  readonly leading?: ReactElement;
  readonly names: readonly string[];
  readonly busy: boolean;
  readonly onMove: (name: string, direction: ColumnMoveDirection) => void;
}

const DIRECTIONS = [
  ['left', '←'],
  ['right', '→'],
] as const;

export function ColumnHeads({ leading, names, busy, onMove }: ColumnHeadsProps): ReactElement {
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

  return (
    <thead ref={headRef}>
      <tr>
        {leading}
        {names.map((name) => (
          <th key={name} aria-label={name}>
            <span>{name}</span>
            {DIRECTIONS.map(([direction, arrow]) => (
              <button
                key={direction}
                type="button"
                aria-label={`Move column ${name} ${direction}`}
                data-move-column={name}
                data-direction={direction}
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
        <th>Actions</th>
      </tr>
    </thead>
  );
}
