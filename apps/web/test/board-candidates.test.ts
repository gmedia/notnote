import { describe, expect, it } from 'vitest';
import { boardCandidatesFor } from '../src/components/database-panel.js';
import { pickBoardGroupProperty } from '../src/board-model.js';
import type { BoardRowLike } from '../src/board-model.js';

function boardRow(id: string, values: Record<string, unknown>): BoardRowLike {
  return { id, values };
}

describe('boardCandidatesFor', () => {
  it('returns no candidates for number/checkbox-only properties despite row value keys', () => {
    const props = [
      { name: 'Score', type: 'number' },
      { name: 'Done', type: 'checkbox' },
    ];
    const rows = [
      boardRow('r1', { Score: 7, Done: true }),
      boardRow('r2', { Score: 9, Done: false }),
    ];
    const candidates = boardCandidatesFor(props, rows);
    expect(candidates).toEqual([]);
    expect(pickBoardGroupProperty(candidates)).toBe('');
  });

  it('excludes known number, checkbox, multi_select, and date properties from row-key fallback', () => {
    const props = [
      { name: 'Name', type: 'title' },
      { name: 'Score', type: 'number' },
      { name: 'Done', type: 'checkbox' },
      { name: 'Tags', type: 'multi_select' },
      { name: 'Due', type: 'date' },
    ];
    const rows = [
      boardRow('r1', {
        Name: 'First',
        Score: 10,
        Done: false,
        Tags: ['a'],
        Due: '2026-12-01',
      }),
    ];
    expect(boardCandidatesFor(props, rows)).toEqual([{ name: 'Name', type: 'title' }]);
  });

  it('keeps eligible metadata in order and appends unseen row keys once without duplicates', () => {
    const props = [
      { name: 'Owner', type: 'text' },
      { name: 'Name', type: 'title' },
      { name: 'State', type: 'status' },
    ];
    const rows = [
      boardRow('r1', { Owner: 'Ann', Name: 'Task A', Stage: 'Todo', State: 'Open' }),
      boardRow('r2', { Owner: 'Ben', Name: 'Task B', Stage: 'Done', State: 'Closed' }),
    ];
    expect(boardCandidatesFor(props, rows)).toEqual([
      { name: 'Owner', type: 'text' },
      { name: 'Name', type: 'title' },
      { name: 'State', type: 'status' },
      { name: 'Stage', type: 'text' },
    ]);
    expect(pickBoardGroupProperty(boardCandidatesFor(props, rows))).toBe('State');
  });

  it('handles empty inputs and never mutates frozen inputs', () => {
    const props = Object.freeze([Object.freeze({ name: 'Score', type: 'number' })]);
    const rows = Object.freeze([Object.freeze(boardRow('r1', Object.freeze({ Score: 1 })))]);
    expect(boardCandidatesFor([], [])).toEqual([]);
    expect(boardCandidatesFor(props, rows)).toEqual([]);
    expect(props).toEqual([{ name: 'Score', type: 'number' }]);
  });
});
