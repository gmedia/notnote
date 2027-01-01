import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import type { DatabaseRowsStore, RowValues } from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import { createInMemoryPageUpdatesStore } from '../src/in-memory-page-updates-store';
import type { PageUpdatesStore } from '../src/page-updates';
import { copyDuplicateRowValues } from '../src/row-duplicate';
import {
  createPostgresDatabaseRowsStore,
  DATA_SOURCE_ID_SQL,
  DATA_SOURCE_PROPERTIES_SQL,
  DUPLICATE_ROW_VALUES_SQL,
  INSERT_DATABASE_ROW_SQL,
  INSERT_ROW_PAGE_SQL,
  SELECT_ROWS_FOR_DUPLICATE_SQL,
  SHARE_DATA_SOURCE_SQL,
  SHARE_WORKSPACE_SQL,
} from '../src/postgres-database-rows-store';
import { MEMBERSHIP_SQL } from '../src/postgres-store';
import { createApiServer } from '../src/server';
import { COPY_INVALID, COPY_OF_TITLES, COPY_PROPS, COPY_VALUES } from './row-duplicate-cases';

type Reply = { status: number; headers: Headers; text: string; json: unknown };
type Call = (method: string, path: string, body?: string, user?: string) => Promise<Reply>;
const ALICE = resolveStubUserId('alice');
const BOB = resolveStubUserId('bob');
const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

async function serve(
  databaseRowsStore: DatabaseRowsStore,
  pageUpdatesStore?: PageUpdatesStore,
): Promise<Call> {
  const server = createApiServer({
    databaseRowsStore,
    ...(pageUpdatesStore === undefined ? {} : { pageUpdatesStore }),
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected a TCP address');
  return async (method, path, body, user = 'alice') => {
    const res = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method,
      headers: user === '' ? {} : { authorization: 'Bearer stub:' + user },
      ...(body === undefined ? {} : { body }),
    });
    const text = await res.text();
    const json: unknown = text === '' ? undefined : JSON.parse(text);
    return { status: res.status, headers: res.headers, text, json };
  };
}

const rowsPath = (ws: string, ds: string) => `/v1/workspaces/${ws}/data-sources/${ds}/rows`;
const pagesPath = (ws: string, pageId: string) => `/v1/workspaces/${ws}/pages/${pageId}`;
const outcome = (r: Reply) => {
  const { error } = r.json as { error: string | { code: string } };
  return [r.status, typeof error === 'string' ? error : error.code];
};

async function seed(
  valuesList: readonly RowValues[] = [{ ...COPY_VALUES }],
  pageUpdatesStore?: PageUpdatesStore,
) {
  const ws = randomUUID();
  const store = createInMemoryDatabaseRowsStore({
    workspaces: [{ id: ws, memberIds: [ALICE, BOB] }],
  });
  const properties = COPY_PROPS.map((prop) => ({ ...prop }));
  const made = await store.createDatabase(ALICE, ws, { title: 'A', properties });
  const other = await store.createDatabase(ALICE, ws, { title: 'B', properties });
  const rows = [];
  for (const values of valuesList)
    rows.push(await store.addRow(ALICE, ws, made.dataSourceId, values));
  const otherRow = await store.addRow(ALICE, ws, other.dataSourceId, { Name: 'other' });
  const path = rowsPath(ws, made.dataSourceId) + '/duplicate';
  const call = await serve(store, pageUpdatesStore);
  return { ws, made, other, otherRow, store, rows, path, call };
}

async function putContent(call: Call, ws: string, pageId: string, text: string) {
  const reply = await call(
    'POST',
    pagesPath(ws, pageId) + '/updates',
    JSON.stringify({ update: Buffer.from(text).toString('base64') }),
  );
  expect(reply.status).toBe(201);
}

async function pageUpdates(call: Call, ws: string, pageId: string): Promise<string[]> {
  const reply = await call('GET', pagesPath(ws, pageId) + '/updates');
  expect(reply.status).toBe(200);
  const { updates } = reply.json as { updates: { update: string }[] };
  return updates.map(({ update }) => Buffer.from(update, 'base64').toString());
}

describe('bulk row duplicate over HTTP (in-memory)', () => {
  it('copies values, titles, and page content in request order and skips unknown rows', async () => {
    const { ws, made, otherRow, store, rows, path, call } = await seed([
      { ...COPY_VALUES },
      { ...COPY_VALUES, Name: 'Other', Tags: ['a'] },
    ]);
    const [first, second] = rows;
    if (first === undefined || second === undefined) throw new Error('Expected seeded rows');
    await putContent(call, ws, first.pageId, 'first body');
    await putContent(call, ws, second.pageId, 'second body');
    const before = store.snapshot();
    const missing = randomUUID();
    const reply = await call(
      'POST',
      path,
      JSON.stringify({
        rowIds: [second.id, first.id, second.id.toUpperCase(), missing, otherRow.id],
      }),
    );
    expect(reply.status).toBe(201);
    expect(reply.headers.get('cache-control')).toBe('no-store');
    const body = reply.json as {
      created: { rowId: string; pageId: string }[];
      skipped: number;
      failures: unknown[];
    };
    expect(Object.keys(body).sort()).toEqual(['created', 'failures', 'skipped']);
    expect(body.skipped).toBe(2);
    expect(body.failures).toEqual([]);
    expect(body.created).toHaveLength(2);
    expect(body.created.map(({ rowId }) => rowId)).not.toContain(second.id);
    for (const item of body.created) expect(Object.keys(item).sort()).toEqual(['pageId', 'rowId']);

    const copiedFirst = await store.getRow?.(
      ALICE,
      ws,
      made.dataSourceId,
      body.created[1]?.rowId ?? '',
    );
    const copiedSecond = await store.getRow?.(
      ALICE,
      ws,
      made.dataSourceId,
      body.created[0]?.rowId ?? '',
    );
    expect(copiedSecond?.values).toEqual({ ...COPY_VALUES, Name: 'Copy of Other', Tags: ['a'] });
    expect(copiedFirst?.values).toEqual({ ...COPY_VALUES, Name: 'Copy of Plan' });
    expect(await pageUpdates(call, ws, body.created[0]?.pageId ?? '')).toEqual(['second body']);
    expect(await pageUpdates(call, ws, body.created[1]?.pageId ?? '')).toEqual(['first body']);

    const after = store.snapshot();
    expect(after.rows).toHaveLength(before.rows.length + 2);
    expect(after.pages).toHaveLength(before.pages.length + 2);
    for (const original of [first, second]) {
      expect(after.rows.find((row) => row.id === original.id)).toEqual(
        before.rows.find((row) => row.id === original.id),
      );
      expect(after.pages.find((page) => page.id === original.pageId)).toEqual(
        before.pages.find((page) => page.id === original.pageId),
      );
    }
    for (const created of body.created) {
      expect(after.pages.find((page) => page.id === created.pageId)).toMatchObject({
        parentId: null,
        kind: 'database_row',
      });
    }
  });

  it('prefixes titles with Copy of up to 200 code units and keeps an empty title empty', async () => {
    for (const [label, title, expected] of COPY_OF_TITLES) {
      const { ws, made, store, rows, path, call } = await seed([{ Name: title }]);
      const row = rows[0];
      if (row === undefined) throw new Error('Expected a row');
      const reply = await call('POST', path, JSON.stringify({ rowIds: [row.id] }));
      expect(reply.status, label).toBe(201);
      const created = (reply.json as { created: { rowId: string }[] }).created[0];
      const copied = await store.getRow?.(ALICE, ws, made.dataSourceId, created?.rowId ?? '');
      expect(copied?.values, label).toEqual({ Name: expected });
      expect(store.snapshot().pages.find((page) => page.id === copied?.pageId)?.title, label).toBe(
        expected,
      );
      expect(expected.length, label).toBeLessThanOrEqual(200);
    }
    for (const values of [{}, { Score: 1 }]) {
      const { ws, made, store, rows, path, call } = await seed([values]);
      const row = rows[0];
      if (row === undefined) throw new Error('Expected a row');
      const reply = await call('POST', path, JSON.stringify({ rowIds: [row.id] }));
      expect(reply.status).toBe(201);
      const created = (reply.json as { created: { rowId: string }[] }).created[0];
      const copied = await store.getRow?.(ALICE, ws, made.dataSourceId, created?.rowId ?? '');
      expect(copied?.values).toEqual(values);
      expect(store.snapshot().pages.find((page) => page.id === copied?.pageId)?.title).toBe('');
    }
    const types = new Map<string, string>(COPY_PROPS.map(({ name, type }) => [name, type]));
    expect(copyDuplicateRowValues({ Name: '', Score: 1 }, types)).toEqual({
      values: { Name: '', Score: 1 },
      pageTitle: '',
    });
  });

  it('validates the body, enforces the 100-ID limit, and deduplicates IDs', async () => {
    const { store, rows, path, call } = await seed();
    const row = rows[0];
    if (row === undefined) throw new Error('Expected a row');
    const before = store.snapshot();
    const badBodies = [
      '{}',
      '{"rowIds":[]}',
      '{"rowIds":"x"}',
      '{"rowIds":[1]}',
      '{"rowIds":["not-a-uuid"]}',
      `{"rowIds":["${row.id}"],"extra":1}`,
      '[]',
      'null',
      '{broken',
      ' ',
    ];
    for (const body of badBodies) {
      expect(outcome(await call('POST', path, body)), body).toEqual([400, 'invalid_body']);
    }
    const tooMany = JSON.stringify({
      rowIds: Array.from({ length: 101 }, (_, index) => (index === 0 ? row.id : randomUUID())),
    });
    const refused = await call('POST', path, tooMany);
    expect(outcome(refused)).toEqual([400, 'invalid_body']);
    expect((refused.json as { error: { message: string } }).error.message).toContain('100');
    expect(store.snapshot()).toEqual(before);

    const hundredCopies = await call(
      'POST',
      path,
      JSON.stringify({ rowIds: Array.from({ length: 100 }, () => row.id.toUpperCase()) }),
    );
    expect(hundredCopies.status).toBe(201);
    expect(hundredCopies.json).toEqual({
      created: [{ rowId: expect.any(String), pageId: expect.any(String) }],
      skipped: 0,
      failures: [],
    });
    const hundredWithUnknown = await call(
      'POST',
      path,
      JSON.stringify({ rowIds: [row.id, ...Array.from({ length: 99 }, () => randomUUID())] }),
    );
    expect(hundredWithUnknown.status).toBe(201);
    expect(hundredWithUnknown.json).toMatchObject({ skipped: 99, failures: [] });
    for (const method of ['GET', 'PUT', 'PATCH', 'DELETE']) {
      const reply = await call(method, path);
      expect(outcome(reply)).toEqual([405, 'method_not_allowed']);
      expect(reply.headers.get('allow')).toBe('POST');
    }
  });

  it('checks edit access like creating rows and hides other data sources', async () => {
    const { ws, made, store, rows, path, call } = await seed();
    const row = rows[0];
    if (row === undefined) throw new Error('Expected a row');
    const grant = async (level: string) => store.putDatabaseGrant?.(ALICE, ws, made.id, BOB, level);
    for (const [level, expected] of [
      ['none', [404, 'data_source_not_found']],
      ['read', [403, 'forbidden']],
      ['comment', [403, 'forbidden']],
    ] as const) {
      await grant(level);
      const reply = await call('POST', path, JSON.stringify({ rowIds: [row.id] }), 'bob');
      expect(outcome(reply)).toEqual(expected);
      const add = await call(
        'POST',
        rowsPath(ws, made.dataSourceId),
        JSON.stringify({ values: {} }),
        'bob',
      );
      expect(reply.text).toBe(add.text);
    }
    await grant('edit');
    const allowed = await call('POST', path, JSON.stringify({ rowIds: [row.id] }), 'bob');
    expect(allowed.status).toBe(201);
    const eve = await call('POST', path, JSON.stringify({ rowIds: [row.id] }), 'eve');
    expect(outcome(eve)).toEqual([404, 'workspace_not_found']);
  });

  it('reports content copy failures per created row and keeps both rows', async () => {
    const base = createInMemoryPageUpdatesStore();
    let appends = 0;
    const updates: PageUpdatesStore = {
      append: base.append.bind(base),
      replay: base.replay.bind(base),
      appendAll: async (userId, workspaceId, pageId, list) => {
        appends += 1;
        if (appends === 2) throw new Error('disk full');
        const appendAll = base.appendAll;
        if (appendAll === undefined) throw new Error('missing appendAll');
        await appendAll.call(base, userId, workspaceId, pageId, list);
      },
    };
    const { ws, made, store, rows, path, call } = await seed(
      [{ Name: 'one' }, { Name: 'two' }],
      updates,
    );
    const [first, second] = rows;
    if (first === undefined || second === undefined) throw new Error('Expected rows');
    await putContent(call, ws, first.pageId, 'one body');
    await putContent(call, ws, second.pageId, 'two body');
    const reply = await call('POST', path, JSON.stringify({ rowIds: [first.id, second.id] }));
    expect(reply.status).toBe(201);
    const body = reply.json as {
      created: { rowId: string; pageId: string }[];
      skipped: number;
      failures: { rowId: string; reason: string }[];
    };
    expect(body.skipped).toBe(0);
    expect(body.created).toHaveLength(2);
    expect(body.failures).toEqual([{ rowId: body.created[1]?.rowId, reason: 'disk full' }]);
    expect(await pageUpdates(call, ws, body.created[0]?.pageId ?? '')).toEqual(['one body']);
    expect(await pageUpdates(call, ws, body.created[1]?.pageId ?? '')).toEqual([]);
    const kept = await store.getRow?.(ALICE, ws, made.dataSourceId, body.created[1]?.rowId ?? '');
    expect(kept?.values).toEqual({ Name: 'Copy of two' });
  });

  it('refuses a page updates store without atomic appendAll before writing', async () => {
    const base = createInMemoryPageUpdatesStore();
    const updates: PageUpdatesStore = {
      append: base.append.bind(base),
      replay: base.replay.bind(base),
    };
    const { store, rows, path, call } = await seed([{ Name: 'one' }], updates);
    const row = rows[0];
    if (row === undefined) throw new Error('Expected a row');
    const before = store.snapshot();
    const reply = await call('POST', path, JSON.stringify({ rowIds: [row.id] }));
    expect(outcome(reply)).toEqual([501, 'duplicate_store_unsupported']);
    expect(store.snapshot()).toEqual(before);
  });

  it('checks access and visibility before refusing a store without appendAll', async () => {
    const base = createInMemoryPageUpdatesStore();
    const updates: PageUpdatesStore = {
      append: base.append.bind(base),
      replay: base.replay.bind(base),
    };
    const { ws, made, otherRow, store, rows, path, call } = await seed([{ Name: 'one' }], updates);
    const row = rows[0];
    if (row === undefined) throw new Error('Expected a row');
    const before = store.snapshot();

    const missingDs = randomUUID();
    const missingRead = await call('GET', rowsPath(ws, missingDs));
    const missingReply = await call(
      'POST',
      rowsPath(ws, missingDs) + '/duplicate',
      JSON.stringify({ rowIds: [row.id] }),
    );
    expect([missingReply.status, missingReply.text]).toEqual([
      missingRead.status,
      missingRead.text,
    ]);
    expect(outcome(missingReply)).toEqual([404, 'data_source_not_found']);

    const missing = randomUUID();
    const allUnknown = await call(
      'POST',
      path,
      JSON.stringify({ rowIds: [missing, otherRow.id, missing.toUpperCase()] }),
    );
    expect(allUnknown.status).toBe(201);
    expect(allUnknown.json).toEqual({ created: [], skipped: 2, failures: [] });
    expect(store.snapshot()).toEqual(before);

    for (const [level, expected] of [
      ['none', [404, 'data_source_not_found']],
      ['read', [403, 'forbidden']],
      ['comment', [403, 'forbidden']],
    ] as const) {
      await store.putDatabaseGrant?.(ALICE, ws, made.id, BOB, level);
      const reply = await call('POST', path, JSON.stringify({ rowIds: [row.id] }), 'bob');
      expect(outcome(reply), level).toEqual(expected);
      if (level === 'none') {
        const read = await call('GET', rowsPath(ws, made.dataSourceId), undefined, 'bob');
        expect([reply.status, reply.text], level).toEqual([read.status, read.text]);
      }
    }
    expect(store.snapshot()).toEqual(before);
  });
});

const [WS, DS, ROW, PAGE] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const [NEW_ROW, NEW_PAGE] = [randomUUID(), randomUUID()];
type FakeOptions = {
  readonly values?: unknown;
  readonly level?: string | null;
  readonly database?: string | null;
};

function fakePostgres(options: FakeOptions = {}) {
  const { values = COPY_VALUES, level = null, database = null } = options;
  const queries: { sql: string; params: readonly unknown[] }[] = [];
  const chain = [{ page_id: PAGE, depth: 0, level, database_level: database }];
  const answer = (sql: string, params: readonly unknown[]): readonly object[] => {
    switch (sql) {
      case MEMBERSHIP_SQL:
        return [{}];
      case DATA_SOURCE_ID_SQL:
        return [{ id: DS, access_level: database }];
      case DATA_SOURCE_PROPERTIES_SQL:
        return COPY_PROPS;
      case SELECT_ROWS_FOR_DUPLICATE_SQL: {
        const ids = params[2] as readonly string[];
        return ids.includes(ROW)
          ? [
              {
                id: ROW,
                page_id: PAGE,
                values,
                values_text: JSON.stringify(values),
                page_chain: chain,
              },
            ]
          : [];
      }
      case DUPLICATE_ROW_VALUES_SQL:
        return [{ id: ROW, raw: JSON.stringify({ ...(values as object), Name: 'Copy of Plan' }) }];
      case INSERT_ROW_PAGE_SQL:
        return [{ id: NEW_PAGE }];
      case INSERT_DATABASE_ROW_SQL:
        return [{ id: NEW_ROW, page_id: params[2], values: JSON.parse(String(params[3])) }];
      default:
        return [];
    }
  };
  const client = {
    query: async (sql: string, params: readonly unknown[] = []) => {
      queries.push({ sql, params });
      return { rows: answer(sql, params) };
    },
    release: () => undefined,
  };
  const pool = { connect: async () => client } as unknown as Pool;
  const store = createPostgresDatabaseRowsStore({ pool }) as Required<DatabaseRowsStore>;
  return {
    store,
    sqls: () => queries.map(({ sql }) => sql),
    writes: () =>
      queries.filter(({ sql }) => [INSERT_ROW_PAGE_SQL, INSERT_DATABASE_ROW_SQL].includes(sql)),
    queries,
  };
}

describe('bulk row duplicate on Postgres (fake pool)', () => {
  it('preflights access and visibility without writing', async () => {
    const visible = fakePostgres();
    expect(await visible.store.preflightDuplicateRows(ALICE, WS, DS, [ROW, randomUUID()])).toEqual({
      copyable: 1,
      skipped: 1,
    });
    expect(visible.writes()).toEqual([]);

    const hidden = fakePostgres({ level: 'none' });
    expect(await hidden.store.preflightDuplicateRows(ALICE, WS, DS, [ROW])).toEqual({
      copyable: 0,
      skipped: 1,
    });
    expect(hidden.writes()).toEqual([]);

    const denied = fakePostgres({ database: 'read' });
    await expect(denied.store.preflightDuplicateRows(ALICE, WS, DS, [ROW])).rejects.toThrow(
      'Forbidden',
    );
    expect(denied.writes()).toEqual([]);
  });

  it('checks access and visibility before requiring appendAll over HTTP', async () => {
    const base = createInMemoryPageUpdatesStore();
    const updates: PageUpdatesStore = {
      append: base.append.bind(base),
      replay: base.replay.bind(base),
    };
    const path = rowsPath(WS, DS) + '/duplicate';
    const visible = fakePostgres();
    const visibleCall = await serve(visible.store, updates);
    const skipped = await visibleCall(
      'POST',
      path,
      JSON.stringify({ rowIds: [randomUUID(), ROW] }),
    );
    expect(outcome(skipped)).toEqual([501, 'duplicate_store_unsupported']);
    expect(visible.writes()).toEqual([]);

    const unknownCall = await serve(fakePostgres().store, updates);
    const unknown = await unknownCall('POST', path, JSON.stringify({ rowIds: [randomUUID()] }));
    expect(unknown.status).toBe(201);
    expect(unknown.json).toEqual({ created: [], skipped: 1, failures: [] });

    const denied = fakePostgres({ database: 'read' });
    const deniedCall = await serve(denied.store, updates);
    const forbidden = await deniedCall('POST', path, JSON.stringify({ rowIds: [ROW] }));
    expect(outcome(forbidden)).toEqual([403, 'forbidden']);
    expect(denied.writes()).toEqual([]);
  });

  it('reads visible rows in one statement, writes like addRow, and skips hidden IDs', async () => {
    const fake = fakePostgres();
    const missing = randomUUID();
    const result = await fake.store.duplicateRows(ALICE, WS, DS, [ROW, missing]);
    expect(result).toEqual({
      created: [{ rowId: NEW_ROW, pageId: NEW_PAGE, sourcePageId: PAGE }],
      skipped: 1,
    });
    expect(fake.writes()).toHaveLength(2);
    expect(fake.writes()[0]?.params).toEqual([WS, 'Copy of Plan']);
    expect(fake.writes()[1]?.params).toEqual([
      WS,
      DS,
      NEW_PAGE,
      JSON.stringify({ ...COPY_VALUES, Name: 'Copy of Plan' }),
    ]);
    const sqls = fake.sqls();
    expect(sqls.indexOf(SHARE_WORKSPACE_SQL)).toBeLessThan(sqls.indexOf(SHARE_DATA_SOURCE_SQL));
    expect(sqls.indexOf(DATA_SOURCE_ID_SQL)).toBeLessThan(
      sqls.indexOf(SELECT_ROWS_FOR_DUPLICATE_SQL),
    );
    expect(sqls.at(-1)).toBe('COMMIT');

    const hidden = fakePostgres({ level: 'none' });
    expect(await hidden.store.duplicateRows(ALICE, WS, DS, [ROW])).toEqual({
      created: [],
      skipped: 1,
    });
    expect(hidden.writes()).toEqual([]);

    const denied = fakePostgres({ database: 'read' });
    await expect(denied.store.duplicateRows(ALICE, WS, DS, [ROW])).rejects.toThrow('Forbidden');
    expect(denied.writes()).toEqual([]);
  });

  it('keeps an explicitly stored empty title empty without prefixing it', async () => {
    const fake = fakePostgres({ values: { ...COPY_VALUES, Name: '' } });
    const result = await fake.store.duplicateRows(ALICE, WS, DS, [ROW]);
    expect(result).toEqual({
      created: [{ rowId: NEW_ROW, pageId: NEW_PAGE, sourcePageId: PAGE }],
      skipped: 0,
    });
    expect(fake.writes()).toHaveLength(2);
    expect(fake.writes()[0]?.params).toEqual([WS, '']);
    expect(fake.writes()[1]?.params).toEqual([
      WS,
      DS,
      NEW_PAGE,
      JSON.stringify({ ...COPY_VALUES, Name: '' }),
    ]);
    expect(fake.sqls()).not.toContain(DUPLICATE_ROW_VALUES_SQL);
  });

  it('rejects invalid stored values and rolls back without writing', async () => {
    for (const [prop, value] of COPY_INVALID) {
      const fake = fakePostgres({ values: { ...COPY_VALUES, [prop]: value } });
      await expect(fake.store.duplicateRows(ALICE, WS, DS, [ROW]), prop).rejects.toThrow(
        'Bad value: ' + prop,
      );
      expect(fake.writes(), prop).toEqual([]);
      expect(fake.sqls().at(-1), prop).toBe('ROLLBACK');
    }
  });
});
