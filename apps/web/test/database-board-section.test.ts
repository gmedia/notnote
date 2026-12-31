// @vitest-environment jsdom
import { Fragment, act, createElement as h, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiClientError } from '../src/api.js';
import { CellSaves } from '../src/cell-saves.js';
import type { CellSavesState } from '../src/cell-saves.js';
import { createDatabaseClient } from '../src/database-client.js';
import type {
  DatabaseClient,
  DatabasePropertyDto,
  DatabaseRowDto,
  RowValues,
} from '../src/database-client.js';
import { DatabaseBoardSection } from '../src/components/database-board-section.js';
import type { DatabaseBoardSectionProps } from '../src/components/database-board-section.js';
import { useCellEdits } from '../src/use-cell-edits.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const PROPS: DatabasePropertyDto[] = [
  { name: 'Name', type: 'title', position: 0 },
  {
    name: 'Stage',
    type: 'select',
    position: 1,
    config: { options: [{ name: 'Todo' }, { name: 'Doing' }, { name: 'Done' }] },
  },
  { name: 'Score', type: 'number', position: 2 },
];

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason?: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

type AddCall = { readonly dsId: string; readonly values: RowValues };

function fakeApi(rowsByDs: Map<string, DatabaseRowDto[]>) {
  const addCalls: AddCall[] = [];
  const addHandlers: Array<(call: AddCall) => Promise<Response>> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const method = init?.method ?? 'GET';
    const dsMatch = /\/data-sources\/([^/]+)\/rows$/.exec(url.pathname);
    const dsId = dsMatch?.[1] !== undefined ? decodeURIComponent(dsMatch[1]) : '';
    if (method === 'GET' && dsId !== '') {
      return jsonResponse(200, { rows: rowsByDs.get(dsId) ?? [] });
    }
    if (method === 'POST' && dsId !== '') {
      const parsed: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
      const values =
        typeof parsed === 'object' && parsed !== null && 'values' in parsed
          ? (parsed as { values: RowValues }).values
          : {};
      const call: AddCall = { dsId, values };
      addCalls.push(call);
      const handler = addHandlers.shift();
      if (handler !== undefined) return handler(call);
      const row: DatabaseRowDto = {
        id: `created-${addCalls.length}`,
        pageId: `created-page-${addCalls.length}`,
        values: { Name: 'New card', ...values },
      };
      rowsByDs.set(dsId, [...(rowsByDs.get(dsId) ?? []), row]);
      return jsonResponse(201, row);
    }
    return jsonResponse(404, { error: { code: 'not_found', message: 'Not found' } });
  };
  const client: DatabaseClient = createDatabaseClient({
    workspaceId: 'ws-1',
    subject: 'alice',
    fetchImpl,
  });
  return { client, addCalls, addHandlers };
}

function sectionProps(
  overrides: Partial<DatabaseBoardSectionProps> & Pick<DatabaseBoardSectionProps, 'client'>,
): DatabaseBoardSectionProps {
  return {
    workspaceId: 'ws-1',
    subject: 'alice',
    dataSourceId: 'ds-1',
    scopeKey: '["alice","ws-1","ds-1"]',
    source: {},
    sourceKey: 'source-a',
    refreshSeq: 0,
    listDatabasesLoading: false,
    columns: PROPS,
    hiddenColumns: [],
    layoutGroupBy: 'Stage',
    saves: new CellSaves(async () => undefined),
    savesState: {
      values: new Map(),
      failures: [],
      sources: new Map(),
    },
    columnChange: null,
    locked: false,
    rowHost: undefined,
    startAddingRow: () => () => true,
    onGroupBy: () => undefined,
    onRefresh: () => undefined,
    ...overrides,
  };
}

let root: Root | undefined;
let container: HTMLDivElement | undefined;
let tableEdits: ReturnType<typeof useCellEdits> | undefined;

afterEach(async () => {
  if (root !== undefined) {
    await act(async () => {
      root?.unmount();
    });
  }
  container?.remove();
  root = undefined;
  container = undefined;
  tableEdits = undefined;
});

async function flush(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await act(async () => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
    });
  }
}

function renderSection(saves: CellSaves) {
  function Harness({ props }: { readonly props: DatabaseBoardSectionProps }) {
    const savesState: CellSavesState = useSyncExternalStore(
      saves.subscribe,
      saves.getState,
      saves.getState,
    );
    return h(DatabaseBoardSection, { ...props, saves, savesState });
  }
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  return {
    host: container,
    render: async (props: DatabaseBoardSectionProps): Promise<void> => {
      await act(async () => {
        root?.render(h(Harness, { props }));
      });
      await flush(2);
    },
  };
}

function columnEl(host: HTMLElement, key: string): HTMLElement {
  const found = host.querySelector<HTMLElement>(
    `[data-testid="board-column"][data-column-key="${CSS.escape(key)}"]`,
  );
  if (found === null) throw new Error(`Missing column ${key}`);
  return found;
}

async function clickNewInColumn(host: HTMLElement, key: string): Promise<void> {
  const button = columnEl(host, key).querySelector('button[data-testid="board-column-new"]');
  if (!(button instanceof HTMLButtonElement)) throw new Error(`Missing New button for ${key}`);
  await act(async () => {
    button.click();
  });
  await flush(1);
}

async function typeIntoInput(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await flush(1);
}

function titleInputIn(host: HTMLElement, columnKey: string): HTMLInputElement {
  const input = columnEl(host, columnKey).querySelector<HTMLInputElement>(
    '[data-testid="board-card-title-input"]',
  );
  if (input === null) throw new Error(`Missing title input in ${columnKey}`);
  return input;
}

async function keyboardMove(host: HTMLElement, rowId: string, arrowKey: string): Promise<void> {
  const card = host.querySelector(`[data-testid="board-card"][data-row-id="${CSS.escape(rowId)}"]`);
  if (!(card instanceof HTMLElement)) throw new Error(`Missing card ${rowId}`);
  await act(async () => {
    card.focus();
    for (const key of [' ', arrowKey, ' ']) {
      card.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    }
  });
  await flush(2);
}

describe('DatabaseBoardSection numeric groups', () => {
  it('sends numeric values for New and keyboard moves in a numeric group column', async () => {
    const rowsByDs = new Map<string, DatabaseRowDto[]>([
      [
        'ds-1',
        [
          { id: 'r1', pageId: 'p1', values: { Name: 'Two card', Score: 2 } },
          { id: 'r2', pageId: 'p2', values: { Name: 'Ten card', Score: 10 } },
        ],
      ],
    ]);
    const api = fakeApi(rowsByDs);
    const updates: RowValues[] = [];
    const saves = new CellSaves(async (_ds, _rowId, values) => {
      updates.push(values);
      return rowsByDs.get('ds-1')?.[0] ?? { id: 'r1', pageId: 'p1', values };
    });
    const view = renderSection(saves);
    await view.render(
      sectionProps({
        client: api.client,
        layoutGroupBy: 'Score',
        saves,
      }),
    );

    await clickNewInColumn(view.host, 'v:2');
    expect(api.addCalls).toHaveLength(1);
    expect(api.addCalls[0]?.values['Score']).toBe(2);
    expect(typeof api.addCalls[0]?.values['Score']).toBe('number');
    const input = columnEl(view.host, 'v:2').querySelector(
      '[data-testid="board-card-title-input"]',
    );
    expect(input).not.toBeNull();
    await act(async () => {
      input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });

    await keyboardMove(view.host, 'r1', 'ArrowLeft');
    expect(updates).toEqual([{ Score: 10 }]);
    expect(typeof updates[0]?.['Score']).toBe('number');
    expect(columnEl(view.host, 'v:10').querySelector('[data-row-id="r1"]')).not.toBeNull();
  });
});

describe('DatabaseBoardSection failure scoping', () => {
  it('does not show a failed New after switching board views and never strands New disabled', async () => {
    const rowsByDs = new Map<string, DatabaseRowDto[]>([
      ['ds-1', [{ id: 'r1', pageId: 'p1', values: { Name: 'Alpha', Stage: 'Todo' } }]],
    ]);
    const api = fakeApi(rowsByDs);
    const pendingCreate = deferred<Response>();
    api.addHandlers.push(() => pendingCreate.promise);
    const saves = new CellSaves(async () => undefined);
    const view = renderSection(saves);
    const base = sectionProps({ client: api.client, saves });

    await view.render({ ...base, sourceKey: 'source-a' });
    await clickNewInColumn(view.host, 'v:Todo');
    expect(api.addCalls).toHaveLength(1);

    await view.render({ ...base, sourceKey: 'source-b' });
    const newButton = columnEl(view.host, 'v:Todo').querySelector<HTMLButtonElement>(
      'button[data-testid="board-column-new"]',
    );
    expect(newButton?.disabled).toBe(false);

    await act(async () => {
      pendingCreate.resolve(
        jsonResponse(400, { error: { code: 'bad', message: 'Create refused on view A' } }),
      );
    });
    await flush(3);
    expect(view.host.querySelector('[data-testid="board-add-error"]')).toBeNull();
    expect(view.host.textContent).not.toContain('Create refused on view A');

    api.addHandlers.push(async () =>
      jsonResponse(400, { error: { code: 'bad', message: 'Create refused on view B' } }),
    );
    await clickNewInColumn(view.host, 'v:Todo');
    await flush(2);
    expect(view.host.querySelector('[data-testid="board-add-error"]')?.textContent).toContain(
      'Create refused on view B',
    );
  });

  it('scopes failed move alerts to their originating boardKey and database, including late failures', async () => {
    const rowsByDs = new Map<string, DatabaseRowDto[]>([
      ['ds-1', [{ id: 'r1', pageId: 'p1', values: { Name: 'Alpha', Stage: 'Todo' } }]],
      ['ds-2', [{ id: 'r9', pageId: 'p9', values: { Name: 'Other db', Stage: 'Todo' } }]],
    ]);
    const api = fakeApi(rowsByDs);
    const patchGate = deferred<DatabaseRowDto>();
    const saves = new CellSaves((_ds, _rowId, values) =>
      patchGate.promise.then(() => {
        return { id: 'r1', pageId: 'p1', values: { Name: 'Alpha', ...values } };
      }),
    );
    const view = renderSection(saves);
    const base = sectionProps({ client: api.client, saves });

    await view.render({ ...base, sourceKey: 'source-a' });
    await keyboardMove(view.host, 'r1', 'ArrowRight');
    expect(saves.getState().sources.get('ds-1')?.running).toBe(1);

    await view.render({ ...base, sourceKey: 'source-b' });
    await act(async () => {
      patchGate.reject(new Error('PATCH failed for view A'));
    });
    await flush(3);
    expect(saves.getState().failures).toHaveLength(1);
    expect(view.host.querySelectorAll('[data-testid="cell-save-error"]')).toHaveLength(0);

    await view.render({ ...base, sourceKey: 'source-a' });
    expect(view.host.querySelectorAll('[data-testid="cell-save-error"]')).toHaveLength(1);
    const dismiss = [...view.host.querySelectorAll('button')].find(
      (button) => button.textContent === 'Dismiss',
    );
    await act(async () => {
      dismiss?.click();
    });
    expect(view.host.querySelectorAll('[data-testid="cell-save-error"]')).toHaveLength(0);

    saves.report(
      {
        dataSourceId: 'ds-2',
        rowId: 'r9',
        rowLabel: 'Other db',
        column: 'Stage',
        draft: { text: '', labels: [] },
      },
      'Failure from another database',
    );
    await flush(1);
    expect(view.host.querySelectorAll('[data-testid="cell-save-error"]')).toHaveLength(0);

    await view.render({ ...base, dataSourceId: 'ds-2', scopeKey: '["alice","ws-1","ds-2"]' });
    expect(view.host.querySelectorAll('[data-testid="cell-save-error"]')).toHaveLength(0);
    expect(view.host.textContent).not.toContain('Failure from another database');

    await keyboardMove(view.host, 'r9', 'ArrowRight');
    await flush(3);
    expect(view.host.querySelectorAll('[data-testid="cell-save-error"]')).toHaveLength(1);
    expect(view.host.textContent).toContain('Request failed');
  });

  it('keeps a pending move optimistic only on the board view that started it', async () => {
    const rowsByDs = new Map<string, DatabaseRowDto[]>([
      ['ds-1', [{ id: 'r1', pageId: 'p1', values: { Name: 'Alpha', Stage: 'Todo' } }]],
    ]);
    const api = fakeApi(rowsByDs);
    const patchGate = deferred<DatabaseRowDto>();
    const saves = new CellSaves(() => patchGate.promise);
    const view = renderSection(saves);
    const base = sectionProps({ client: api.client, saves });

    await view.render({ ...base, sourceKey: 'source-a' });
    await keyboardMove(view.host, 'r1', 'ArrowRight');
    expect(columnEl(view.host, 'v:Doing').querySelector('[data-row-id="r1"]')).not.toBeNull();

    await view.render({ ...base, sourceKey: 'source-b' });
    await flush(3);
    expect(columnEl(view.host, 'v:Todo').querySelector('[data-row-id="r1"]')).not.toBeNull();
    expect(columnEl(view.host, 'v:Doing').querySelector('[data-row-id="r1"]')).toBeNull();

    await act(async () => {
      patchGate.reject(new Error('PATCH failed for view A'));
    });
    await flush(3);
    expect(columnEl(view.host, 'v:Todo').querySelector('[data-row-id="r1"]')).not.toBeNull();
    expect(columnEl(view.host, 'v:Doing').querySelector('[data-row-id="r1"]')).toBeNull();
    expect(view.host.querySelectorAll('[data-testid="cell-save-error"]')).toHaveLength(0);

    await view.render({ ...base, sourceKey: 'source-a' });
    await flush(2);
    expect(columnEl(view.host, 'v:Todo').querySelector('[data-row-id="r1"]')).not.toBeNull();
    expect(view.host.querySelectorAll('[data-testid="cell-save-error"]')).toHaveLength(1);
  });

  it('never renders table cell save or unmount report failures on a board switched to mid-save', async () => {
    const rowsByDs = new Map<string, DatabaseRowDto[]>([
      ['ds-1', [{ id: 'r1', pageId: 'p1', values: { Name: 'Alpha', Stage: 'Todo' } }]],
    ]);
    const api = fakeApi(rowsByDs);
    const patchGate = deferred<DatabaseRowDto>();
    const saves = new CellSaves(() => patchGate.promise);
    const tableRows = rowsByDs.get('ds-1') ?? [];
    let mode: 'table' | 'board' = 'table';

    function TableProbe({ savesState }: { readonly savesState: CellSavesState }): null {
      tableEdits = useCellEdits({
        dataSourceId: 'ds-1',
        rows: tableRows,
        columns: PROPS,
        columnChange: null,
        saves,
        savesState,
        locked: false,
        loading: false,
        reloadRows: async () => ({ status: 'superseded' }),
      });
      return null;
    }

    function Harness({ props }: { readonly props: DatabaseBoardSectionProps }) {
      const savesState = useSyncExternalStore(saves.subscribe, saves.getState, saves.getState);
      return h(
        Fragment,
        null,
        mode === 'table'
          ? h(TableProbe, { savesState })
          : h(DatabaseBoardSection, { ...props, saves, savesState }),
      );
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const base = sectionProps({ client: api.client, saves });
    const renderMode = async (next: 'table' | 'board'): Promise<void> => {
      mode = next;
      await act(async () => {
        root?.render(h(Harness, { props: { ...base, sourceKey: 'board-view-b' } }));
      });
      await flush(3);
    };

    await renderMode('table');
    const row = tableRows[0];
    const edits = tableEdits;
    if (row === undefined || edits === undefined) {
      throw new Error('The table probe did not mount with a row');
    }

    await act(async () => {
      edits.toggle(row, 'Stage');
      edits.open(row, 'Name', { text: 'unsaved title', labels: [] });
    });
    expect(saves.getState().sources.get('ds-1')?.running).toBe(1);

    await renderMode('board');
    expect(saves.getState().failures.length).toBeGreaterThanOrEqual(1);
    expect(viewCount(container, 'cell-save-error')).toBe(0);

    await act(async () => {
      patchGate.reject(new ApiClientError('Table PATCH refused late', 503, 'unavailable'));
    });
    await flush(3);

    expect(saves.getState().failures).toHaveLength(2);
    expect(viewCount(container, 'cell-save-error')).toBe(0);
    expect(container?.textContent).not.toContain('Table PATCH refused late');
    expect(container?.textContent).not.toContain('unsaved title');
  });
});

describe('DatabaseBoardSection title drafts', () => {
  it('preserves a typed New-card title per scope when switching databases and creating another card', async () => {
    const rowsByDs = new Map<string, DatabaseRowDto[]>([
      ['ds-1', []],
      ['ds-2', []],
    ]);
    const api = fakeApi(rowsByDs);
    const saves = new CellSaves(async () => undefined);
    const view = renderSection(saves);
    const base = sectionProps({ client: api.client, saves });

    await view.render({ ...base, dataSourceId: 'ds-1', scopeKey: '["alice","ws-1","ds-1"]' });
    await clickNewInColumn(view.host, 'v:Todo');
    await typeIntoInput(titleInputIn(view.host, 'v:Todo'), 'Draft A');

    await view.render({ ...base, dataSourceId: 'ds-2', scopeKey: '["alice","ws-1","ds-2"]' });
    expect(view.host.querySelector('[data-testid="board-card-title-input"]')).toBeNull();
    await clickNewInColumn(view.host, 'v:Todo');
    await typeIntoInput(titleInputIn(view.host, 'v:Todo'), 'Draft B');

    await view.render({ ...base, dataSourceId: 'ds-1', scopeKey: '["alice","ws-1","ds-1"]' });
    expect(titleInputIn(view.host, 'v:Todo').value).toBe('Draft A');
    expect(saves.getState().failures).toEqual([]);

    await view.render({ ...base, dataSourceId: 'ds-2', scopeKey: '["alice","ws-1","ds-2"]' });
    expect(titleInputIn(view.host, 'v:Todo').value).toBe('Draft B');
  });

  it('commits an existing draft before opening a New card editor for another row in the same scope', async () => {
    const rowsByDs = new Map<string, DatabaseRowDto[]>([['ds-1', []]]);
    const api = fakeApi(rowsByDs);
    const updates: RowValues[] = [];
    const saves = new CellSaves(async (_ds, rowId, values) => {
      updates.push(values);
      return { id: rowId, pageId: rowId, values };
    });
    const view = renderSection(saves);
    await view.render(sectionProps({ client: api.client, saves }));

    await clickNewInColumn(view.host, 'v:Todo');
    await typeIntoInput(titleInputIn(view.host, 'v:Todo'), 'First card');
    await clickNewInColumn(view.host, 'v:Doing');
    await flush(2);

    expect(updates).toEqual([{ Name: 'First card' }]);
    expect(titleInputIn(view.host, 'v:Doing').value).toBe('');
  });

  it('reports a typed title on the current board when switching views loses its row', async () => {
    const rowsByDs = new Map<string, DatabaseRowDto[]>([['ds-1', []]]);
    const api = fakeApi(rowsByDs);
    const saves = new CellSaves(async () => undefined);
    const view = renderSection(saves);
    const base = sectionProps({ client: api.client, saves });

    await view.render({ ...base, sourceKey: 'source-a' });
    await clickNewInColumn(view.host, 'v:Todo');
    await typeIntoInput(titleInputIn(view.host, 'v:Todo'), 'Draft across views');

    rowsByDs.set('ds-1', []);
    await view.render({ ...base, sourceKey: 'source-b' });
    await flush(3);
    expect(view.host.querySelector('[data-testid="board-card-title-input"]')).toBeNull();
    const alert = view.host.querySelector('[data-testid="cell-save-error"]');
    expect(alert?.textContent).toContain('Draft across views');
    expect(alert?.textContent).toContain('the row is no longer shown');
  });

  it('shows a failed title save from a draft opened in another view on the current board', async () => {
    const rowsByDs = new Map<string, DatabaseRowDto[]>([['ds-1', []]]);
    const api = fakeApi(rowsByDs);
    const saves = new CellSaves(async () => {
      throw new ApiClientError('Title refused on new view', 400, 'invalid_value');
    });
    const view = renderSection(saves);
    const base = sectionProps({ client: api.client, saves });

    await view.render({ ...base, sourceKey: 'source-a' });
    await clickNewInColumn(view.host, 'v:Todo');
    await typeIntoInput(titleInputIn(view.host, 'v:Todo'), 'Title across views');

    await view.render({ ...base, sourceKey: 'source-b' });
    await flush(3);
    const input = titleInputIn(view.host, 'v:Todo');
    expect(input.value).toBe('Title across views');
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flush(3);
    const alert = view.host.querySelector('[data-testid="cell-save-error"]');
    expect(alert?.textContent).toContain('Title refused on new view');
    expect(alert?.textContent).toContain('Title across views');
  });

  it('reports typed title text instead of dropping it when the board closes', async () => {
    const rowsByDs = new Map<string, DatabaseRowDto[]>([['ds-1', []]]);
    const api = fakeApi(rowsByDs);
    const saves = new CellSaves(async () => undefined);
    const view = renderSection(saves);
    await view.render(sectionProps({ client: api.client, saves }));

    await clickNewInColumn(view.host, 'v:Todo');
    await typeIntoInput(titleInputIn(view.host, 'v:Todo'), 'Draft before close');
    await act(async () => {
      root?.unmount();
    });
    root = undefined;

    const failures = saves.getState().failures;
    expect(failures).toHaveLength(1);
    expect(failures[0]?.draft.text).toBe('Draft before close');
    expect(failures[0]?.reason).toContain('board was closed');
  });
});

function viewCount(host: HTMLElement | undefined, testId: string): number {
  return host?.querySelectorAll(`[data-testid="${testId}"]`).length ?? -1;
}
