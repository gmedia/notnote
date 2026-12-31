import { createElement as h, createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  NO_VALUE_LABEL,
  UNGROUPED_COLUMN_KEY,
  boardCardItemForRow,
  boardColumnKeyForRow,
  buildBoardColumns,
} from '../src/board-model.js';
import { DatabaseBoard } from '../src/components/database-board.js';
import type { DatabaseBoardProps } from '../src/components/database-board.js';
import type { DatabaseRowDto } from '../src/database-client.js';

const rows: DatabaseRowDto[] = [
  {
    id: 'r1',
    pageId: 'p1',
    values: {
      Name: 'Alpha task',
      Stage: 'Todo',
      Owner: 'Ann',
      Score: 4,
      Priority: 'High',
      Extra: 'sixth',
      HiddenProp: 'secret',
    },
  },
  {
    id: 'r2',
    pageId: 'p2',
    values: { Name: 'Beta task', Stage: 'Todo', Owner: 'Ben' },
  },
  {
    id: 'r3',
    pageId: 'p3',
    values: { Name: 'Done task', Stage: 'Done', Owner: 'Cid' },
  },
  {
    id: 'r4',
    pageId: 'p4',
    values: { Name: 'Blank stage', Stage: '' },
  },
];

const columnsMeta = [
  { name: 'Name', type: 'title' },
  { name: 'Stage', type: 'select' },
  { name: 'Owner', type: 'text' },
  { name: 'Score', type: 'number' },
  { name: 'Priority', type: 'text' },
  { name: 'Extra', type: 'text' },
];

function renderBoard(overrides: Partial<DatabaseBoardProps> = {}): string {
  const built = buildBoardColumns(rows, 'Stage', {
    optionNames: ['Todo', 'Doing', 'Done'],
  });
  const props: DatabaseBoardProps = {
    rootRef: createRef<HTMLDivElement | null>(),
    rowsCount: rows.length,
    status: 'ready',
    error: null,
    groupNames: ['Name', 'Stage', 'Owner'],
    groupBy: 'Stage',
    onGroupBy: () => undefined,
    onRefresh: () => undefined,
    columns: built.map((column) => ({
      key: column.key,
      label: column.label,
      rows: column.rows,
      collapsed: column.key === 'v:Doing',
    })),
    cardItem: (row) => boardCardItemForRow(row, columnsMeta, 'Name'),
    originKeyOf: (row) => boardColumnKeyForRow(row, 'Stage'),
    pickedRowId: null,
    draggingRowId: null,
    dropTargetKey: null,
    editingRowId: null,
    draft: '',
    addDisabled: false,
    hasMore: false,
    loadingMore: false,
    moreError: null,
    announcement: '',
    onToggleColumn: () => undefined,
    onNewInColumn: () => undefined,
    onLoadMore: () => undefined,
    onOpenRow: () => undefined,
    onDraftChange: () => undefined,
    onCommitTitle: () => undefined,
    onDragEvent: () => undefined,
    onKeyDown: () => undefined,
    ...overrides,
  };
  return renderToStaticMarkup(h(DatabaseBoard, props));
}

describe('DatabaseBoard markup', () => {
  it('renders option-ordered columns, No value last, and right per-column counts', () => {
    const html = renderBoard();
    const labels = ['Todo', 'Doing', 'Done', NO_VALUE_LABEL].map((label) =>
      html.indexOf(`data-column-label="${label}"`),
    );
    expect(labels.every((at) => at >= 0)).toBe(true);
    expect([...labels].sort((a, b) => a - b)).toEqual(labels);
    expect(html).toContain('data-testid="board-total-count">4</div>');
    expect(html).toContain('data-testid="board-column-count">2</span>');
    expect(html).toContain('data-testid="board-column-count">0</span>');
    expect(html).toContain('data-testid="board-column-count">1</span>');
  });

  it('shows title and up to four non-hidden values per card and four New buttons', () => {
    const html = renderBoard();
    expect(html).toContain(
      'data-testid="board-card-title" class="nn-board-card-title">Alpha task</div>',
    );
    const firstCardStart = html.indexOf('data-row-id="r1"');
    const secondCardStart = html.indexOf('data-testid="board-card"', firstCardStart + 1);
    const firstCard = html.slice(firstCardStart, secondCardStart);
    expect(firstCard.split('data-testid="board-card-value"').length - 1).toBe(4);
    expect(firstCard).toContain('data-column="Owner"');
    expect(firstCard).not.toContain('data-column="Name"');
    expect(firstCard).not.toContain('secret');
    expect(html.split('data-testid="board-column-new"').length - 1).toBe(4);
    expect(html).toContain('>New</button>');
  });

  it('keeps a collapsed column accessible and its count visible while cards are hidden', () => {
    const html = renderBoard();
    expect(html).toContain('aria-label="Collapse column Todo"');
    expect(html).toContain('aria-label="Expand column Doing"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('hidden=""');
  });

  it('announces screen reader status and offers more rows loading when more exist', () => {
    const html = renderBoard({
      hasMore: true,
      announcement: 'Picked up card "Alpha task".',
      dropTargetKey: UNGROUPED_COLUMN_KEY,
    });
    expect(html).toContain('data-testid="board-live-region"');
    expect(html).toContain('role="status"');
    expect(html).toContain('Picked up card &quot;Alpha task&quot;.');
    expect(html).toContain('data-testid="board-rows-more">More rows are available</span>');
    expect(html).toContain('data-testid="board-load-more"');
    expect(html).toContain('Load more rows');
  });

  it('renders a title input on the card being edited instead of plain title text', () => {
    const html = renderBoard({ editingRowId: 'r4', draft: 'Typed draft' });
    expect(html).toContain('data-testid="board-card-title-input"');
    expect(html).toContain('value="Typed draft"');
  });
});
