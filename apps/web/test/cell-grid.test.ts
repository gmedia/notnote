import { describe, expect, it } from 'vitest';
import {
  ACTIONS_STOP,
  HEAD_ROW,
  SELECTION_STOP,
  columnStop,
  findTabStop,
  moveInGrid,
  stepCell,
} from '../src/cell-grid.js';

const NAME = columnStop('Name');
const SCORE = columnStop('Score');
const ROWS = [HEAD_ROW, 'r1', 'r2'];
const STOPS = [SELECTION_STOP, NAME, SCORE, ACTIONS_STOP];
const at = (rowId: string, stop: string) => ({ rowId, stop });

describe('moveInGrid', () => {
  it.each([
    ['ArrowRight', at('r1', NAME), at('r1', SCORE)],
    ['ArrowLeft', at('r1', NAME), at('r1', SELECTION_STOP)],
    ['ArrowDown', at('r1', NAME), at('r2', NAME)],
    ['ArrowUp', at('r1', NAME), at(HEAD_ROW, NAME)],
    ['Home', at('r2', SCORE), at('r2', SELECTION_STOP)],
    ['End', at('r2', NAME), at('r2', ACTIONS_STOP)],
  ])('%s moves to the next place', (key, from, to) => {
    expect(moveInGrid(ROWS, STOPS, from, key)).toEqual(to);
  });

  it('goes to the corners with Ctrl and leaves other keys with Ctrl alone', () => {
    const from = at('r1', SCORE);
    expect(moveInGrid(ROWS, STOPS, from, 'Home', true)).toEqual(at(HEAD_ROW, SELECTION_STOP));
    expect(moveInGrid(ROWS, STOPS, from, 'End', true)).toEqual(at('r2', ACTIONS_STOP));
    expect(moveInGrid(ROWS, STOPS, from, 'ArrowDown', true)).toBeNull();
  });

  it.each([
    ['ArrowLeft', at('r1', SELECTION_STOP)],
    ['ArrowRight', at('r1', ACTIONS_STOP)],
    ['ArrowUp', at(HEAD_ROW, NAME)],
    ['ArrowDown', at('r2', NAME)],
    ['Home', at('r1', SELECTION_STOP)],
    ['a', at('r1', NAME)],
    ['ArrowDown', at('gone', NAME)],
    ['ArrowDown', at('r1', columnStop('Gone'))],
  ])('%s does not move from an edge or an unknown place', (key, from) => {
    expect(moveInGrid(ROWS, STOPS, from, key)).toBeNull();
  });

  it('keeps a database column called like a fixed one apart', () => {
    const stops = [SELECTION_STOP, columnStop('actions'), ACTIONS_STOP];
    expect(moveInGrid(ROWS, stops, at('r1', columnStop('actions')), 'ArrowRight')).toEqual(
      at('r1', ACTIONS_STOP),
    );
  });
});

describe('stepCell', () => {
  const rows = ['r1', 'r2'];
  const cells = [NAME, SCORE];

  it('goes on in the next and previous row and ends at the corners', () => {
    expect(stepCell(rows, cells, at('r1', NAME), 1)).toEqual(at('r1', SCORE));
    expect(stepCell(rows, cells, at('r1', SCORE), 1)).toEqual(at('r2', NAME));
    expect(stepCell(rows, cells, at('r2', NAME), -1)).toEqual(at('r1', SCORE));
    expect(stepCell(rows, cells, at('r2', SCORE), 1)).toBeNull();
    expect(stepCell(rows, cells, at('r1', NAME), -1)).toBeNull();
    expect(stepCell(rows, cells, at('gone', NAME), 1)).toBeNull();
  });
});

describe('findTabStop', () => {
  const rows = ['r1', 'r2', 'r3'];

  it('starts at the first cell and keeps a place that is still there', () => {
    expect(findTabStop(rows, STOPS, null, 0)).toEqual(at('r1', NAME));
    expect(findTabStop(rows, STOPS, at('r2', SCORE), 0)).toEqual(at('r2', SCORE));
  });

  it('stays near a row or column that is gone', () => {
    expect(findTabStop(rows, STOPS, at('gone', SCORE), 1)).toEqual(at('r2', SCORE));
    expect(findTabStop(rows, STOPS, at('gone', SCORE), 9)).toEqual(at('r3', SCORE));
    expect(findTabStop(rows, STOPS, at('r2', columnStop('Gone')), 1)).toEqual(at('r2', NAME));
    expect(findTabStop([], STOPS, at('r1', NAME), 0)).toBeNull();
  });
});
