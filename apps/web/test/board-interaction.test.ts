import { describe, expect, it } from 'vitest';
import {
  IDLE_BOARD_DRAG,
  exceedsDragThreshold,
  reduceBoardDrag,
} from '../src/board-interaction.js';
import type { BoardDragContext, BoardDragEvent, BoardDragState } from '../src/board-interaction.js';

const columns = [
  { key: 'v:Todo', label: 'Todo' },
  { key: 'v:Doing', label: 'Doing' },
  { key: 'v:Done', label: 'Done' },
];

const context: BoardDragContext = {
  columns,
  titleOf: () => 'Task A',
};

function run(start: BoardDragState, events: readonly BoardDragEvent[]) {
  let state = start;
  const announcements: string[] = [];
  const moves: Array<{ rowId: string; targetKey: string }> = [];
  for (const event of events) {
    const result = reduceBoardDrag(state, event, context);
    state = result.state;
    if (result.announcement !== '') announcements.push(result.announcement);
    if (result.move !== null) moves.push(result.move);
  }
  return { state, announcements, moves };
}

describe('reduceBoardDrag keyboard model', () => {
  it('picks up with Space, moves with arrows, drops with Space and reports each step', () => {
    const { state, announcements, moves } = run(IDLE_BOARD_DRAG, [
      { type: 'key', key: 'ArrowRight' },
      { type: 'pick-up', rowId: 'r1', originKey: 'v:Todo' },
      { type: 'key', key: 'ArrowRight' },
      { type: 'key', key: 'ArrowDown' },
      { type: 'key', key: ' ' },
    ]);
    expect(state).toEqual({ phase: 'idle' });
    expect(moves).toEqual([{ rowId: 'r1', targetKey: 'v:Done' }]);
    expect(announcements[0]).toContain('Picked up card "Task A"');
    expect(announcements[1]).toContain('Doing');
    expect(announcements[2]).toContain('Done');
    expect(announcements[3]).toContain('Dropped card "Task A" in column Done');
  });

  it('clamps at the first and last column so arrows never reorder inside a column', () => {
    const { state, moves } = run(IDLE_BOARD_DRAG, [
      { type: 'pick-up', rowId: 'r1', originKey: 'v:Todo' },
      { type: 'key', key: 'ArrowLeft' },
      { type: 'key', key: 'ArrowUp' },
      { type: 'key', key: 'ArrowRight' },
      { type: 'key', key: 'ArrowLeft' },
      { type: 'key', key: 'Escape' },
    ]);
    expect(state).toEqual({ phase: 'idle' });
    expect(moves).toEqual([]);
  });

  it('cancels with Escape without moving and announces the original column', () => {
    const { state, announcements, moves } = run(IDLE_BOARD_DRAG, [
      { type: 'pick-up', rowId: 'r1', originKey: 'v:Todo' },
      { type: 'key', key: 'ArrowRight' },
      { type: 'key', key: 'Escape' },
    ]);
    expect(state).toEqual({ phase: 'idle' });
    expect(moves).toEqual([]);
    expect(announcements.at(-1)).toContain('Cancelled moving card "Task A"');
    expect(announcements.at(-1)).toContain('Todo');
  });

  it('does not emit a save when dropped back in the original column or from idle keys', () => {
    const same = run(IDLE_BOARD_DRAG, [
      { type: 'pick-up', rowId: 'r1', originKey: 'v:Todo' },
      { type: 'key', key: 'ArrowRight' },
      { type: 'key', key: 'ArrowLeft' },
      { type: 'key', key: ' ' },
    ]);
    expect(same.moves).toEqual([]);
    expect(same.announcements.at(-1)).toContain('Todo');
    const idleKey = run(IDLE_BOARD_DRAG, [{ type: 'key', key: 'ArrowRight' }]);
    expect(idleKey.state).toEqual(IDLE_BOARD_DRAG);
  });
});

describe('reduceBoardDrag pointer and HTML5 drag model', () => {
  it('tracks drag-over column and returns one move on drop into another column', () => {
    const started = reduceBoardDrag(
      IDLE_BOARD_DRAG,
      { type: 'drag-start', rowId: 'r1', originKey: 'v:Todo' },
      context,
    );
    const over = reduceBoardDrag(
      started.state,
      { type: 'drag-over', columnKey: 'v:Done' },
      context,
    );
    expect(over.state).toEqual({
      phase: 'dragging',
      rowId: 'r1',
      originKey: 'v:Todo',
      targetKey: 'v:Done',
    });
    const dropped = reduceBoardDrag(over.state, { type: 'drop' }, context);
    expect(dropped.state).toEqual(IDLE_BOARD_DRAG);
    expect(dropped.move).toEqual({ rowId: 'r1', targetKey: 'v:Done' });
    expect(dropped.announcement).toContain('Done');
  });

  it('does not move when dropped outside columns, on origin, or cancelled, and end keeps picked state', () => {
    const started: BoardDragState = {
      phase: 'dragging',
      rowId: 'r1',
      originKey: 'v:Todo',
      targetKey: 'v:Done',
    };
    const outside = reduceBoardDrag(started, { type: 'drag-over', columnKey: null }, context);
    expect(reduceBoardDrag(outside.state, { type: 'drop' }, context).move).toBeNull();
    expect(reduceBoardDrag(started, { type: 'drop', columnKey: null }, context).move).toBeNull();
    expect(reduceBoardDrag(started, { type: 'cancel' }, context).state).toEqual(IDLE_BOARD_DRAG);

    const picked: BoardDragState = {
      phase: 'picked',
      rowId: 'r1',
      originKey: 'v:Todo',
      targetKey: 'v:Doing',
    };
    expect(reduceBoardDrag(picked, { type: 'end' }, context).state).toEqual(picked);
  });

  it('detects pointer drag distance past a threshold without DOM events', () => {
    expect(exceedsDragThreshold(10, 10, 12, 12)).toBe(false);
    expect(exceedsDragThreshold(10, 10, 20, 10)).toBe(true);
    expect(exceedsDragThreshold(10, 10, 10, 2)).toBe(true);
  });
});
