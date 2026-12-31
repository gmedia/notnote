import { NO_VALUE_LABEL, UNGROUPED_COLUMN_KEY } from './board-model.js';

export const BOARD_DRAG_INSTRUCTIONS =
  'Press Space to pick up this card, arrow keys to move it to another column, Space to drop it, Escape to cancel.';

export type BoardDragState =
  | { readonly phase: 'idle' }
  | {
      readonly phase: 'picked';
      readonly rowId: string;
      readonly originKey: string;
      readonly targetKey: string;
    }
  | {
      readonly phase: 'dragging';
      readonly rowId: string;
      readonly originKey: string;
      readonly targetKey: string | null;
    };

export type BoardDragEvent =
  | { readonly type: 'pick-up'; readonly rowId: string; readonly originKey: string }
  | { readonly type: 'key'; readonly key: string }
  | { readonly type: 'drag-start'; readonly rowId: string; readonly originKey: string }
  | { readonly type: 'drag-over'; readonly columnKey: string | null }
  | { readonly type: 'drop'; readonly columnKey?: string | null; readonly rowId?: string }
  | { readonly type: 'cancel' }
  | { readonly type: 'end' };

export interface BoardDragContext {
  readonly columns: readonly { readonly key: string; readonly label: string }[];
  readonly titleOf: (rowId: string) => string;
}

export interface BoardDragResult {
  readonly state: BoardDragState;
  readonly announcement: string;
  readonly move: { readonly rowId: string; readonly targetKey: string } | null;
}

export const IDLE_BOARD_DRAG: BoardDragState = { phase: 'idle' };

export const BOARD_DRAG_KEYS: ReadonlySet<string> = new Set([
  ' ',
  'Spacebar',
  'Space',
  'Escape',
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
]);

function labelOf(columns: BoardDragContext['columns'], key: string): string {
  if (key === UNGROUPED_COLUMN_KEY) return NO_VALUE_LABEL;
  return columns.find((column) => column.key === key)?.label ?? key;
}

function unchanged(state: BoardDragState): BoardDragResult {
  return { state, announcement: '', move: null };
}

function dropPicked(
  state: Extract<BoardDragState, { phase: 'picked' }>,
  context: BoardDragContext,
): BoardDragResult {
  const title = context.titleOf(state.rowId);
  const targetLabel = labelOf(context.columns, state.targetKey);
  const move =
    state.targetKey === state.originKey ? null : { rowId: state.rowId, targetKey: state.targetKey };
  return {
    state: IDLE_BOARD_DRAG,
    announcement: `Dropped card "${title}" in column ${targetLabel}.`,
    move,
  };
}

function arrowTargetKey(
  state: Extract<BoardDragState, { phase: 'picked' }>,
  key: string,
  columns: BoardDragContext['columns'],
): string {
  const current = columns.findIndex((column) => column.key === state.targetKey);
  const from = current >= 0 ? current : 0;
  const delta = key === 'ArrowLeft' || key === 'ArrowUp' ? -1 : 1;
  const next = Math.min(columns.length - 1, Math.max(0, from + delta));
  return columns[next]?.key ?? state.targetKey;
}

/** Pure keyboard and pointer/HTML5 drag model; every step says what a screen reader hears. */
export function reduceBoardDrag(
  state: BoardDragState,
  event: BoardDragEvent,
  context: BoardDragContext,
): BoardDragResult {
  if (event.type === 'pick-up') {
    if (state.phase !== 'idle') return unchanged(state);
    const title = context.titleOf(event.rowId);
    return {
      state: {
        phase: 'picked',
        rowId: event.rowId,
        originKey: event.originKey,
        targetKey: event.originKey,
      },
      announcement: `Picked up card "${title}". Use arrow keys to move to another column, Space to drop, Escape to cancel.`,
      move: null,
    };
  }

  if (event.type === 'key') {
    if (state.phase !== 'picked') return unchanged(state);
    if (event.key === ' ' || event.key === 'Spacebar' || event.key === 'Space') {
      return dropPicked(state, context);
    }
    if (event.key === 'Escape') {
      const title = context.titleOf(state.rowId);
      const originLabel = labelOf(context.columns, state.originKey);
      return {
        state: IDLE_BOARD_DRAG,
        announcement: `Cancelled moving card "${title}". It stays in column ${originLabel}.`,
        move: null,
      };
    }
    if (
      event.key === 'ArrowLeft' ||
      event.key === 'ArrowRight' ||
      event.key === 'ArrowUp' ||
      event.key === 'ArrowDown'
    ) {
      if (context.columns.length === 0) return unchanged(state);
      const targetKey = arrowTargetKey(state, event.key, context.columns);
      const nextState = { ...state, targetKey };
      const index = context.columns.findIndex((column) => column.key === targetKey);
      const label = labelOf(context.columns, targetKey);
      return {
        state: nextState,
        announcement: `Card "${context.titleOf(state.rowId)}" is over column ${label} (${index + 1} of ${context.columns.length}). Press Space to drop.`,
        move: null,
      };
    }
    return unchanged(state);
  }

  if (event.type === 'drag-start') {
    return {
      state: {
        phase: 'dragging',
        rowId: event.rowId,
        originKey: event.originKey,
        targetKey: event.originKey,
      },
      announcement: '',
      move: null,
    };
  }

  if (event.type === 'drag-over') {
    if (state.phase !== 'dragging') return unchanged(state);
    if (state.targetKey === event.columnKey) return unchanged(state);
    return unchanged({ ...state, targetKey: event.columnKey });
  }

  if (event.type === 'drop') {
    if (state.phase !== 'dragging') return unchanged(state);
    const targetKey = event.columnKey !== undefined ? event.columnKey : state.targetKey;
    const title = context.titleOf(state.rowId);
    if (targetKey === null || targetKey === state.originKey) {
      return {
        state: IDLE_BOARD_DRAG,
        announcement: `Card "${title}" stays in column ${labelOf(context.columns, state.originKey)}.`,
        move: null,
      };
    }
    return {
      state: IDLE_BOARD_DRAG,
      announcement: `Moved card "${title}" to column ${labelOf(context.columns, targetKey)}.`,
      move: { rowId: state.rowId, targetKey },
    };
  }

  if (event.type === 'cancel') {
    if (state.phase === 'idle') return unchanged(state);
    if (state.phase === 'dragging') return unchanged(IDLE_BOARD_DRAG);
    const title = context.titleOf(state.rowId);
    return {
      state: IDLE_BOARD_DRAG,
      announcement: `Cancelled moving card "${title}". It stays in column ${labelOf(context.columns, state.originKey)}.`,
      move: null,
    };
  }

  if (state.phase !== 'dragging') return unchanged(state);
  return unchanged(IDLE_BOARD_DRAG);
}

/** True once a pointer has moved far enough that a press is a drag, not a click. */
export function exceedsDragThreshold(
  startX: number,
  startY: number,
  clientX: number,
  clientY: number,
  threshold = 5,
): boolean {
  return Math.abs(clientX - startX) > threshold || Math.abs(clientY - startY) > threshold;
}
