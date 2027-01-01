// @vitest-environment jsdom
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import type { DatabaseRowDto } from '../src/database-client.js';
import type { RowHost } from '../src/open-row-model.js';
import { useOpenRelatedRow } from '../src/use-open-related.js';
import type { OpenRelatedNavigation } from '../src/use-open-related.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const row: DatabaseRowDto = { id: 'r1', pageId: 'p1', values: {} };

type OpenRelated = (targetDataSourceId: string, rowId: string) => Promise<string | null>;

let latest: OpenRelated | undefined;
let root: Root | undefined;
let container: HTMLDivElement | undefined;
let opened = false;
let answerRow: ((value: DatabaseRowDto) => void) | undefined;

function host(): RowHost {
  return {
    sideSlot: null,
    page: null,
    onOpenPage: async () => {
      opened = true;
      return true;
    },
    onAccessEnded: () => undefined,
    onTitle: () => undefined,
  };
}

function Probe({ navigation }: { readonly navigation: OpenRelatedNavigation }): null {
  latest = useOpenRelatedRow({
    client: {
      getRow: () =>
        new Promise<DatabaseRowDto>((resolve) => {
          answerRow = resolve;
        }),
    },
    host: host(),
    isCurrent: () => true,
    navigation,
  });
  return null;
}

async function mount(navigation: OpenRelatedNavigation): Promise<void> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(h(Probe, { navigation }));
  });
}

async function update(navigation: OpenRelatedNavigation): Promise<void> {
  await act(async () => {
    root?.render(h(Probe, { navigation }));
  });
}

afterEach(async () => {
  if (root !== undefined) {
    await act(async () => {
      root?.unmount();
    });
  }
  container?.remove();
  root = undefined;
  container = undefined;
  latest = undefined;
  answerRow = undefined;
  opened = false;
});

function baseNavigation(): OpenRelatedNavigation {
  return {
    scopeKey: '["alice","ws","ds"]',
    tabId: 'plain',
    layout: { type: 'table', hidden: [], widths: {} },
    layoutType: 'table',
    viewId: '',
    viewMode: 'table',
    rowPageId: '',
    pageKey: 'database',
    filter: { filterProp: '', op: 'eq', value: '', sortProp: '', order: 'asc' },
    lines: { filters: [], sorts: [] },
    sourceKey: '["controls",[],[]]',
    paging: { nextOffset: null, busy: false, error: null },
    sideRowId: null,
    rowCount: 2,
  };
}

describe('useOpenRelatedRow', () => {
  it('opens a linked row when navigation stays the same', async () => {
    await mount(baseNavigation());
    if (latest === undefined) throw new Error('hook did not mount');
    const call = latest('ds-target', 'r1');
    await act(async () => {
      answerRow?.(row);
      await Promise.resolve();
    });
    expect(await call).toBeNull();
    expect(opened).toBe(true);
  });

  it.each([
    ['applied filter', { filter: { filterProp: 'Name', op: 'eq', value: 'Alice' } }],
    ['filter lines', { lines: { filters: [{ prop: 'Name', op: 'eq', value: 'Alice' }] } }],
    ['source', { sourceKey: '["controls",[["Name","eq","Alice"]],[]]' }],
    ['paging', { paging: { nextOffset: 200, busy: false, error: null } }],
    ['layout', { layout: { type: 'board', hidden: [], widths: {} } }],
    ['side row', { sideRowId: 'r2' }],
    ['row count', { rowCount: 3 }],
  ] as const)('drops a late row answer after the %s changes', async (_name, change) => {
    const navigation = baseNavigation();
    await mount(navigation);
    if (latest === undefined) throw new Error('hook did not mount');
    const call = latest('ds-target', 'r1');
    await update({ ...navigation, ...change });
    await act(async () => {
      answerRow?.(row);
      await Promise.resolve();
    });
    expect(await call).toBeNull();
    expect(opened).toBe(false);
  });
});
