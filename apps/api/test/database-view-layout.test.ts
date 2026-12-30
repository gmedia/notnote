import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import {
  readViewConfig,
  readViewLayout,
  serializeDatabaseViewJson,
  validateRowsQuery,
  validateStoredViewRowsQuery,
  validateViewConfigForTypes,
  withLayoutJson,
} from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import {
  INSERT_VIEW_SQL,
  SELECT_VIEW_SQL,
  UPDATE_VIEW_SQL,
  createPostgresDatabaseRowsStore,
} from '../src/postgres-database-rows-store';
import {
  FULL_BOARD,
  INVALID_LAYOUTS,
  LAYOUT_PROPS,
  RENAMED_BOARD,
  VALID_LAYOUTS,
} from './view-layout-cases';

const TYPES: ReadonlyMap<string, string> = new Map(LAYOUT_PROPS.map((p) => [p.name, p.type]));
const USER = randomUUID();
const INVALID_BODY = expect.objectContaining({ code: 'invalid_body' });

async function seeded() {
  const ws = randomUUID();
  const store = createInMemoryDatabaseRowsStore({ workspaces: [{ id: ws, memberIds: [USER] }] });
  const properties = LAYOUT_PROPS.map((p) => ({ ...p }));
  const { dataSourceId: ds } = await store.createDatabase(USER, ws, { title: 'DB', properties });
  return {
    create: (name: string, config?: unknown) =>
      store.createView!(USER, ws, ds, { name, ...(config === undefined ? {} : { config }) }),
    update: (id: string, body: unknown) => store.updateView!(USER, ws, ds, id, body),
    duplicate: (id: string, name: string) => store.duplicateView!(USER, ws, ds, id, { name }),
    layoutOf: async (id: string) => (await store.getView!(USER, ws, ds, id)).config.layout,
    layouts: async () => (await store.listViews!(USER, ws, ds)).map((v) => v.config.layout),
    rows: (id: string) => store.listViewRows!(USER, ws, ds, id),
    add: (values: Record<string, unknown>) => store.addRow(USER, ws, ds, values),
    rename: (from: string, name: string) => store.renameProperty!(USER, ws, ds, from, { name }),
    remove: (name: string) => store.deleteProperty!(USER, ws, ds, name),
  };
}

describe('view layout rules', () => {
  it('accepts every valid layout unchanged', () => {
    for (const layout of VALID_LAYOUTS) {
      const config = validateViewConfigForTypes(TYPES, { layout });
      expect(config).toEqual({ filters: [], sorts: [], layout });
      expect(readViewLayout(TYPES, layout)).toEqual(layout);
    }
    expect(validateViewConfigForTypes(TYPES, {})).toEqual({ filters: [], sorts: [] });
  });

  it('refuses every invalid layout, and leaves its invalid parts out when it is stored', () => {
    for (const [layout, answer] of INVALID_LAYOUTS) {
      const label = JSON.stringify(layout);
      expect(() => validateViewConfigForTypes(TYPES, { layout }), label).toThrow(INVALID_BODY);
      const read = readViewConfig(TYPES, { filters: [], meta: 1, layout });
      expect(read, label).toEqual({ filters: [], meta: 1, layout: answer });
      expect(validateViewConfigForTypes(TYPES, { layout: read.layout }).layout).toEqual(answer);
    }
    for (const key of ['layout', 'hidden', 'widths', 'wrap'])
      expect(() =>
        validateViewConfigForTypes(TYPES, {
          layout: key === 'layout' ? undefined : { type: 'table', [key]: undefined },
        }),
      ).toThrow(INVALID_BODY);
  });

  it('is not a part of a row query and does not change the rows of a view', () => {
    const page = { limit: 1, offset: 0 };
    const query = { filters: [], sorts: [], layout: { type: 'table' as const } };
    expect(validateRowsQuery(TYPES, { ...query, page })).toEqual({ filters: [], sorts: [], page });
    for (const [layout] of INVALID_LAYOUTS)
      expect(validateStoredViewRowsQuery(TYPES, { layout })).toEqual({ filters: [], sorts: [] });
  });

  it('adds a layout to the text of a config without changing its numbers', () => {
    const layout = '{"type":"list"}';
    expect(withLayoutJson('{}', layout)).toBe('{"layout":{"type":"list"}}');
    expect(withLayoutJson('{"n": 1e400}', layout)).toBe('{"n": 1e400,"layout":{"type":"list"}}');
  });
});

describe('view layouts in the in-memory store', () => {
  it('answers a table without a layout and keeps a layout that an update does not name', async () => {
    const db = await seeded();
    expect((await db.create('Plain')).config.layout).toEqual({ type: 'table' });
    const { id, config } = await db.create('Board', { layout: FULL_BOARD });
    expect(config).toEqual({ filters: [], sorts: [], layout: FULL_BOARD });

    const filters = [{ prop: 'Score', op: 'gt', value: '1' }];
    for (const body of [{ name: 'Named' }, { name: 'Filtered', config: { filters } }])
      expect((await db.update(id, body)).config.layout).toEqual(FULL_BOARD);
    const copy = await db.duplicate(id, 'Copy');
    expect(copy.config).toEqual({ filters, sorts: [], layout: FULL_BOARD });

    const bad = { name: 'Bad', config: { layout: { type: 'board' } } };
    await expect(db.update(id, bad)).rejects.toMatchObject({ code: 'invalid_body' });
    const layout = { type: 'list' };
    expect((await db.update(id, { name: 'List', config: { layout } })).config).toEqual({
      filters: [],
      sorts: [],
      layout,
    });
    expect(await db.layouts()).toEqual([{ type: 'table' }, layout, FULL_BOARD]);
  });

  it('renames a column in all layouts', async () => {
    const db = await seeded();
    const board = await db.create('Board', { layout: FULL_BOARD });
    const other = await db.create('Other', { layout: { type: 'list', hidden: ['Score'] } });
    await db.rename('Stage', 'Phase');
    expect(await db.layoutOf(board.id)).toEqual(RENAMED_BOARD);
    expect(await db.layoutOf(other.id)).toEqual({ type: 'list', hidden: ['Score'] });
  });

  it('refuses to delete the column of a board and removes other columns from the layout', async () => {
    const db = await seeded();
    const { id } = await db.create('Board', { layout: FULL_BOARD });
    await expect(db.remove('Stage')).rejects.toMatchObject({ code: 'property_in_use' });
    expect(await db.layoutOf(id)).toEqual(FULL_BOARD);
    await db.remove('Notes');
    const widths = { T: 1000, Stage: 60 };
    expect(await db.layoutOf(id)).toEqual({ ...FULL_BOARD, hidden: ['Stage'], widths });

    const layout = { type: 'table', hidden: ['Stage'], widths };
    await db.update(id, { name: 'Table', config: { layout } });
    await db.remove('Stage');
    expect(await db.layoutOf(id)).toEqual({ type: 'table', hidden: [], widths: { T: 1000 } });
  });

  it('returns whole rows, whatever the layout hides', async () => {
    const db = await seeded();
    await db.add({ T: 'a', Notes: 'n', Stage: 's' });
    const plain = await db.create('Plain');
    const board = await db.create('Board', { layout: FULL_BOARD });
    expect(await db.rows(board.id)).toEqual(await db.rows(plain.id));
  });
});

describe('view layouts in the Postgres store', () => {
  const id = randomUUID();
  const stored = { type: 'board', groupBy: 'Gone', hidden: ['Notes', 'Gone'], big: 1 };
  const layoutText = JSON.stringify(stored).replace('"big":1', '"big":1e400');

  function fake() {
    const queries: { sql: string; params: unknown[] }[] = [];
    const view = {
      id,
      data_source_id: id,
      name: 'V',
      config: { filters: [], layout: stored },
      config_text: '{"filters": []}',
      layout_text: layoutText,
      column_types: Object.fromEntries(TYPES),
      position: 0,
    };
    const client = {
      query: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        if (sql.startsWith('SELECT id FROM views')) return { rows: [] };
        return { rows: sql.startsWith('SELECT name, type') ? [...LAYOUT_PROPS] : [view] };
      },
      release: () => undefined,
    };
    const pool = { connect: async () => client } as unknown as Pool;
    return { store: createPostgresDatabaseRowsStore({ pool }), queries };
  }

  it('answers only the valid parts, in the object and in its text', async () => {
    const view = await fake().store.getView!(USER, id, id, id);
    const layout = { type: 'table', hidden: ['Notes'] };
    expect(view.config).toEqual({ filters: [], layout });
    expect(serializeDatabaseViewJson(view)).toContain(
      `"config":{"filters": [],"layout":${JSON.stringify(layout)}}`,
    );
  });

  it('copies the stored text and leaves a layout that is not sent to the database', async () => {
    const { store, queries } = fake();
    await store.duplicateView!(USER, id, id, id, { name: 'Copy' });
    const inserted = queries.find((q) => q.sql === INSERT_VIEW_SQL);
    expect(inserted?.params[3]).toBe(`{"filters": [],"layout":${layoutText}}`);

    await store.updateView!(USER, id, id, id, { name: 'V', config: {} });
    const updated = queries.find((q) => q.sql === UPDATE_VIEW_SQL);
    expect(updated?.params[4]).toBe('{"filters":[],"sorts":[]}');
    expect(UPDATE_VIEW_SQL).toContain("jsonb_build_object('layout', config -> 'layout')");
    expect(SELECT_VIEW_SQL).toContain('jsonb_object_agg(p.name, p.type)');
  });
});
