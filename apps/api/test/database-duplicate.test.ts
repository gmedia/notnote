import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import {
  DUPLICATE_DATABASE_LIMIT_MESSAGE,
  MAX_DUPLICATE_DATABASE_ROWS,
  buildDuplicateDatabaseInput,
  duplicateDatabaseTitle,
  parseDuplicateDatabaseBody,
} from '../src/database-duplicate';
import type {
  CreatedDatabaseDto,
  DatabasePropertyDto,
  DatabaseRowDto,
  DuplicateDatabaseResult,
} from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import { createInMemoryPageUpdatesStore } from '../src/in-memory-page-updates-store';
import type { PageUpdatesStore } from '../src/page-updates';
import { createApiServer } from '../src/server';

const ALICE = resolveStubUserId('dup-alice');
const BOB = resolveStubUserId('dup-bob');
const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

type Reply = { status: number; headers: Headers; text: string; json: unknown };
type Call = (method: string, path: string, body?: unknown, user?: string) => Promise<Reply>;

async function serve(options: Parameters<typeof createApiServer>[0] = {}): Promise<Call> {
  const server = createApiServer(options);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected TCP address');
  return async (method, path, body, user = 'dup-alice') => {
    const payload =
      body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const res = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method,
      headers: {
        ...(user === '' ? {} : { authorization: 'Bearer stub:' + user }),
        ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(payload === undefined ? {} : { body: payload }),
    });
    const text = await res.text();
    const json: unknown = text === '' ? undefined : JSON.parse(text);
    return { status: res.status, headers: res.headers, text, json };
  };
}

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Expected a value');
  return value;
}

const codeOf = (json: unknown): string =>
  (json as { error?: { code?: string } } | undefined)?.error?.code ?? '';

const STD_PROPS = [
  { name: 'Name', type: 'title' },
  { name: 'Notes', type: 'text' },
  { name: 'Score', type: 'number', config: { format: 'idr' } },
  { name: 'Done', type: 'checkbox' },
  {
    name: 'Stage',
    type: 'select',
    config: {
      options: [
        { name: 'open', color: 'blue' },
        { name: 'done', color: 'green' },
      ],
    },
  },
  {
    name: 'Tags',
    type: 'multi_select',
    config: {
      options: [
        { name: 'a', color: 'red' },
        { name: 'b', color: 'yellow' },
      ],
    },
  },
  {
    name: 'State',
    type: 'status',
    config: {
      options: [
        { name: 'todo', color: 'gray' },
        { name: 'shipped', color: 'purple' },
      ],
    },
  },
  { name: 'Due', type: 'date' },
  { name: 'Link', type: 'url' },
  { name: 'Email', type: 'email' },
  { name: 'Phone', type: 'phone' },
] as const;

const STD_VALUES = [
  {
    Name: 'One',
    Notes: 'first',
    Score: 12.5,
    Done: true,
    Stage: 'open',
    Tags: ['a', 'b'],
    State: 'todo',
    Due: '2026-01-02',
    Link: 'https://example.com/a',
    Email: 'one@example.com',
    Phone: '+62 812-3456',
  },
  {
    Name: 'Two',
    Notes: 'second',
    Score: 3,
    Done: false,
    Stage: 'done',
    Tags: ['b'],
    State: 'shipped',
    Due: '2026-02-03',
    Link: 'https://example.com/b',
    Email: 'two@example.com',
    Phone: '081234567',
  },
];

const dbPath = (ws: string) => `/v1/workspaces/${ws}/databases`;
const dupPath = (ws: string, id: string) => `${dbPath(ws)}/${id}/duplicate`;
const rowsPath = (ws: string, ds: string) => `/v1/workspaces/${ws}/data-sources/${ds}/rows`;
const updatesPath = (ws: string, pageId: string) => `/v1/workspaces/${ws}/pages/${pageId}/updates`;

async function seedDatabase(
  call: Call,
  ws: string,
  title = 'Tasks',
): Promise<{ db: CreatedDatabaseDto; rows: DatabaseRowDto[] }> {
  const created = await call('POST', dbPath(ws), { title, properties: STD_PROPS });
  expect(created.status, created.text).toBe(201);
  const db = created.json as CreatedDatabaseDto;
  const rows: DatabaseRowDto[] = [];
  for (const values of STD_VALUES) {
    const added = await call('POST', rowsPath(ws, db.dataSourceId), { values });
    expect(added.status, added.text).toBe(201);
    rows.push(added.json as DatabaseRowDto);
  }
  return { db, rows };
}

describe('duplicate database helpers', () => {
  it('parses the optional body with includeRows defaulting to true', () => {
    expect(parseDuplicateDatabaseBody({})).toEqual({ includeRows: true });
    expect(parseDuplicateDatabaseBody({ includeRows: true })).toEqual({ includeRows: true });
    expect(parseDuplicateDatabaseBody({ includeRows: false })).toEqual({ includeRows: false });
    for (const bad of [
      undefined,
      null,
      [],
      'x',
      1,
      { includeRows: 'false' },
      { includeRows: null },
    ]) {
      expect(() => parseDuplicateDatabaseBody(bad)).toThrowError(
        expect.objectContaining({ code: 'invalid_body' }),
      );
    }
  });

  it('copies the title with Copy of and truncates on a code-point boundary', () => {
    expect(duplicateDatabaseTitle('Tasks')).toBe('Copy of Tasks');
    const long = duplicateDatabaseTitle('x'.repeat(200));
    expect(long).toBe('Copy of ' + 'x'.repeat(192));
    expect(long.length).toBe(200);
    const emoji = duplicateDatabaseTitle('a'.repeat(191) + '\u{1F600}');
    expect(emoji).toBe('Copy of ' + 'a'.repeat(191));
    expect(emoji.length).toBeLessThanOrEqual(200);
    const fits = duplicateDatabaseTitle('a'.repeat(190) + '\u{1F600}');
    expect(fits).toBe('Copy of ' + 'a'.repeat(190) + '\u{1F600}');
    expect(fits.length).toBe(200);
  });

  it('builds validated input with configs and refuses unknown types', () => {
    const properties: DatabasePropertyDto[] = [
      { name: 'Name', type: 'title', position: 0, config: {} },
      { name: 'Score', type: 'number', position: 1, config: { format: 'usd' } },
      {
        name: 'Stage',
        type: 'select',
        position: 2,
        config: { options: [{ name: 'open', color: 'blue' }] },
      },
    ];
    expect(buildDuplicateDatabaseInput('Tasks', properties)).toEqual({
      title: 'Copy of Tasks',
      properties: [
        { name: 'Name', type: 'title', config: {} },
        { name: 'Score', type: 'number', config: { format: 'usd' } },
        {
          name: 'Stage',
          type: 'select',
          config: { options: [{ name: 'open', color: 'blue' }] },
        },
      ],
    });
    const unknown = {
      name: 'X',
      type: 'unknown',
      position: 0,
      config: {},
    } as unknown as DatabasePropertyDto;
    expect(() => buildDuplicateDatabaseInput('D', [unknown])).toThrowError(
      expect.objectContaining({ code: 'invalid_body' }),
    );
  });
});

describe('duplicate database over HTTP (in-memory)', () => {
  it('copies schema, configs, rows, page content, and leaves the original unchanged', async () => {
    const ws = randomUUID();
    const store = createInMemoryDatabaseRowsStore({
      workspaces: [{ id: ws, memberIds: [ALICE, BOB] }],
    });
    const updates = createInMemoryPageUpdatesStore();
    const appendAll = updates.appendAll;
    if (appendAll === undefined) throw new Error('Expected appendAll');
    const call = await serve({ databaseRowsStore: store, pageUpdatesStore: updates });
    const { db, rows } = await seedDatabase(call, ws);
    for (const [index, row] of rows.entries()) {
      await appendAll.call(updates, ALICE, ws, row.pageId, [
        Buffer.from(`row-${index}-a`),
        Buffer.from(`row-${index}-b`),
      ]);
    }
    await store.putDatabaseGrant?.(ALICE, ws, db.id, BOB, 'read');
    const beforeDb = (await call('GET', `${dbPath(ws)}/${db.id}`)).json;
    const beforeRows = (await call('GET', rowsPath(ws, db.dataSourceId))).json;
    const beforeUpdates = await Promise.all(
      rows.map((row) => updates.replay(ALICE, ws, row.pageId, '0', 100)),
    );

    const reply = await call('POST', dupPath(ws, db.id));
    expect(reply.status, reply.text).toBe(201);
    expect(reply.headers.get('cache-control')).toBe('no-store');
    const copy = reply.json as CreatedDatabaseDto & { copiedRows: number; skipped: number };
    expect(Object.keys(copy).sort()).toEqual([
      'copiedRows',
      'dataSourceId',
      'id',
      'properties',
      'skipped',
      'title',
    ]);
    expect(copy.id).not.toBe(db.id);
    expect(copy.dataSourceId).not.toBe(db.dataSourceId);
    expect(copy.title).toBe('Copy of Tasks');
    expect(copy.copiedRows).toBe(2);
    expect(copy.skipped).toBe(0);
    expect(copy.properties).toEqual(db.properties);
    expect(copy.properties.map((p) => p.config)).toEqual([
      {},
      {},
      { format: 'idr' },
      {},
      {
        options: [
          { name: 'open', color: 'blue' },
          { name: 'done', color: 'green' },
        ],
      },
      {
        options: [
          { name: 'a', color: 'red' },
          { name: 'b', color: 'yellow' },
        ],
      },
      {
        options: [
          { name: 'todo', color: 'gray' },
          { name: 'shipped', color: 'purple' },
        ],
      },
      {},
      {},
      {},
      {},
    ]);

    const fetched = await call('GET', `${dbPath(ws)}/${copy.id}`);
    expect(fetched.status).toBe(200);
    expect(fetched.json).toEqual({
      id: copy.id,
      dataSourceId: copy.dataSourceId,
      title: copy.title,
      properties: copy.properties,
    });
    const listed = await call('GET', rowsPath(ws, copy.dataSourceId));
    expect(listed.status).toBe(200);
    const copiedRows = (listed.json as { rows: DatabaseRowDto[] }).rows;
    expect(copiedRows).toHaveLength(2);
    expect(
      copiedRows
        .map((r) => r.values)
        .sort((a, b) => String(a['Name']).localeCompare(String(b['Name']))),
    ).toEqual(
      rows.map((r) => r.values).sort((a, b) => String(a['Name']).localeCompare(String(b['Name']))),
    );
    const snapshot = store.snapshot();
    for (const copiedRow of copiedRows) {
      const source = rows.find((r) => r.values['Name'] === copiedRow.values['Name']);
      if (source === undefined) throw new Error('Missing source row');
      expect(copiedRow.pageId).not.toBe(source.pageId);
      const page = snapshot.pages.find((p) => p.id === copiedRow.pageId);
      expect(page).toMatchObject({
        title: String(copiedRow.values['Name']),
        parentId: null,
        kind: 'database_row',
      });
      const from = must(beforeUpdates[rows.indexOf(source)]);
      const target = await updates.replay(ALICE, ws, copiedRow.pageId, '0', 100);
      expect(target.updates.map((u) => u.update)).toEqual(from.updates.map((u) => u.update));
      expect(target.updates.length).toBe(2);
    }

    expect((await call('GET', `${dbPath(ws)}/${db.id}`)).json).toEqual(beforeDb);
    expect((await call('GET', rowsPath(ws, db.dataSourceId))).json).toEqual(beforeRows);
    const afterUpdates = await Promise.all(
      rows.map((row) => updates.replay(ALICE, ws, row.pageId, '0', 100)),
    );
    expect(afterUpdates).toEqual(beforeUpdates);

    const bobSource = await call('PATCH', `${dbPath(ws)}/${db.id}`, { title: 'No' }, 'dup-bob');
    expect(bobSource.status).toBe(403);
    expect(bobSource.json).toEqual({ error: 'forbidden' });
    const bobCopy = await call('PATCH', `${dbPath(ws)}/${copy.id}`, { title: 'Yes' }, 'dup-bob');
    expect(bobCopy.status, bobCopy.text).toBe(200);
  });

  it('accepts an explicit includeRows true body', async () => {
    const ws = randomUUID();
    const store = createInMemoryDatabaseRowsStore({
      workspaces: [{ id: ws, memberIds: [ALICE] }],
    });
    const call = await serve({ databaseRowsStore: store });
    const { db } = await seedDatabase(call, ws);
    const reply = await call('POST', dupPath(ws, db.id), { includeRows: true });
    expect(reply.status, reply.text).toBe(201);
    expect(reply.json).toMatchObject({ title: 'Copy of Tasks', copiedRows: 2, skipped: 0 });
  });

  it('copies only the schema when includeRows is false', async () => {
    const ws = randomUUID();
    const store = createInMemoryDatabaseRowsStore({
      workspaces: [{ id: ws, memberIds: [ALICE] }],
    });
    const call = await serve({ databaseRowsStore: store });
    const { db, rows } = await seedDatabase(call, ws);
    const before = store.snapshot();
    const reply = await call('POST', dupPath(ws, db.id), { includeRows: false });
    expect(reply.status, reply.text).toBe(201);
    const copy = reply.json as CreatedDatabaseDto & { copiedRows: number; skipped: number };
    expect(copy.title).toBe('Copy of Tasks');
    expect(copy.copiedRows).toBe(0);
    expect(copy.skipped).toBe(0);
    expect(copy.properties).toEqual(db.properties);
    expect((await call('GET', rowsPath(ws, copy.dataSourceId))).json).toEqual({ rows: [] });
    const after = store.snapshot();
    expect(after.databases.filter((d) => d.workspaceId === ws)).toHaveLength(2);
    expect(after.pages.filter((p) => p.workspaceId === ws)).toHaveLength(rows.length);
    expect(after.rows.filter((r) => r.workspaceId === ws)).toEqual(before.rows);
  });

  it('enforces the 2,000 row limit before writing anything', async () => {
    const ws = randomUUID();
    const store = createInMemoryDatabaseRowsStore({
      workspaces: [{ id: ws, memberIds: [ALICE] }],
    });
    const call = await serve({ databaseRowsStore: store });
    const created = await call('POST', dbPath(ws), {
      title: 'Big',
      properties: [
        { name: 'Name', type: 'title' },
        { name: 'N', type: 'number' },
      ],
    });
    expect(created.status).toBe(201);
    const db = created.json as CreatedDatabaseDto;
    const bulkAdd = store.bulkAddRows;
    if (bulkAdd === undefined) throw new Error('Expected bulkAddRows');
    for (let start = 0; start < MAX_DUPLICATE_DATABASE_ROWS; start += 50) {
      const items = Array.from({ length: 50 }, (_, k) => ({
        values: { Name: `row-${start + k}`, N: start + k },
      }));
      await bulkAdd.call(store, ALICE, ws, db.dataSourceId, { items });
    }
    const ok = await call('POST', dupPath(ws, db.id));
    expect(ok.status, ok.text).toBe(201);
    expect(ok.json).toMatchObject({ copiedRows: MAX_DUPLICATE_DATABASE_ROWS, skipped: 0 });
    const extra = await call('POST', rowsPath(ws, db.dataSourceId), {
      values: { Name: 'one-too-many', N: 2000 },
    });
    expect(extra.status).toBe(201);
    const before = store.snapshot();
    const refused = await call('POST', dupPath(ws, db.id));
    expect([refused.status, codeOf(refused.json)]).toEqual([400, 'duplicate_limit_exceeded']);
    expect(refused.json).toEqual({
      error: { code: 'duplicate_limit_exceeded', message: DUPLICATE_DATABASE_LIMIT_MESSAGE },
    });
    expect(store.snapshot()).toEqual(before);
  });

  it('checks access like reading and validates body, method, and custom stores', async () => {
    const ws = randomUUID();
    const store = createInMemoryDatabaseRowsStore({
      workspaces: [{ id: ws, memberIds: [ALICE, BOB] }],
    });
    const call = await serve({ databaseRowsStore: store });
    const { db } = await seedDatabase(call, ws);
    const missing = randomUUID();
    const before = store.snapshot();
    const deny = async (path: string, user: string) => {
      const read = await call('GET', path, undefined, user);
      const dup = await call('POST', `${path}/duplicate`, undefined, user);
      expect([dup.status, dup.text]).toEqual([read.status, read.text]);
    };
    await store.putDatabaseGrant?.(ALICE, ws, db.id, BOB, 'none');
    await deny(`${dbPath(ws)}/${db.id}`, 'dup-bob');
    await deny(`${dbPath(ws)}/${missing}`, 'dup-alice');
    await deny(`${dbPath(ws)}/${db.id}`, 'dup-eve');
    expect(store.snapshot()).toEqual(before);

    await store.putDatabaseGrant?.(ALICE, ws, db.id, BOB, 'read');
    expect((await call('POST', dupPath(ws, db.id), undefined, 'dup-bob')).status).toBe(201);

    const dup = dupPath(ws, db.id);
    expect((await call('POST', dup, undefined, '')).status).toBe(401);
    expect(
      codeOf((await call('POST', `/v1/workspaces/bad/databases/${db.id}/duplicate`)).json),
    ).toBe('invalid_workspace_id');
    expect(codeOf((await call('POST', `/v1/workspaces/${ws}/databases/bad/duplicate`)).json)).toBe(
      'invalid_body',
    );
    for (const method of ['GET', 'PUT', 'PATCH', 'DELETE']) {
      const reply = await call(method, dup);
      expect([reply.status, reply.headers.get('allow')]).toEqual([405, 'POST']);
    }
    for (const body of ['{broken', '[]', 'null', '"x"', '{"includeRows":"false"}']) {
      const reply = await call('POST', dup, body);
      expect([reply.status, codeOf(reply.json)], body).toEqual([400, 'invalid_body']);
    }

    const { createDatabase, addRow, listRows } = store;
    const legacy = await serve({ databaseRowsStore: { createDatabase, addRow, listRows } });
    const legacyReply = await legacy('POST', dup);
    expect([legacyReply.status, codeOf(legacyReply.json)]).toEqual([404, 'database_not_found']);

    const updatesStore = createInMemoryPageUpdatesStore();
    const noBatchCall = await serve({
      databaseRowsStore: store,
      pageUpdatesStore: {
        replay: updatesStore.replay.bind(updatesStore),
        append: async () => {
          throw new Error('append not expected');
        },
      },
    });
    const snapshotBefore = store.snapshot();
    const refused = await noBatchCall('POST', dupPath(ws, db.id));
    expect([refused.status, codeOf(refused.json)]).toEqual([501, 'duplicate_store_unsupported']);
    expect(store.snapshot()).toEqual(snapshotBefore);

    await store.putDatabaseGrant?.(ALICE, ws, db.id, BOB, 'none');
    const snapshotDenied = store.snapshot();
    const deniedRead = await noBatchCall('GET', `${dbPath(ws)}/${db.id}`, undefined, 'dup-bob');
    const deniedDup = await noBatchCall('POST', dupPath(ws, db.id), undefined, 'dup-bob');
    expect([deniedDup.status, deniedDup.text]).toEqual([deniedRead.status, deniedRead.text]);
    expect([deniedDup.status, codeOf(deniedDup.json)]).toEqual([404, 'database_not_found']);
    const missingRead = await noBatchCall('GET', `${dbPath(ws)}/${missing}`);
    const missingDup = await noBatchCall('POST', `${dbPath(ws)}/${missing}/duplicate`);
    expect([missingDup.status, missingDup.text]).toEqual([missingRead.status, missingRead.text]);
    expect([missingDup.status, codeOf(missingDup.json)]).toEqual([404, 'database_not_found']);
    expect(store.snapshot()).toEqual(snapshotDenied);
  });

  it('copies page content with the default server wiring', async () => {
    const ws = randomUUID();
    const store = createInMemoryDatabaseRowsStore({
      workspaces: [{ id: ws, memberIds: [ALICE] }],
    });
    const call = await serve({ databaseRowsStore: store });
    const { db, rows } = await seedDatabase(call, ws);
    const first = must(rows[0]);
    const update = Buffer.from('default-wiring-content').toString('base64');
    const appended = await call('POST', updatesPath(ws, first.pageId), { update });
    expect(appended.status, appended.text).toBe(201);
    const reply = await call('POST', dupPath(ws, db.id));
    expect(reply.status, reply.text).toBe(201);
    const copy = reply.json as CreatedDatabaseDto & { copiedRows: number; skipped: number };
    expect(copy.skipped).toBe(0);
    const copiedRows = (
      (await call('GET', rowsPath(ws, copy.dataSourceId))).json as { rows: DatabaseRowDto[] }
    ).rows;
    const copiedFirst = copiedRows.find((r) => r.values['Name'] === 'One');
    if (copiedFirst === undefined) throw new Error('Missing copied row');
    const replayed = await call('GET', updatesPath(ws, copiedFirst.pageId));
    expect(replayed.status, replayed.text).toBe(200);
    expect(
      (replayed.json as { updates: { update: string }[] }).updates.map((u) => u.update),
    ).toEqual([update]);
  });

  it('fails explicitly when reading row page content fails', async () => {
    const ws = randomUUID();
    const store = createInMemoryDatabaseRowsStore({
      workspaces: [{ id: ws, memberIds: [ALICE] }],
    });
    const base = createInMemoryPageUpdatesStore();
    const appendAll = base.appendAll;
    if (appendAll === undefined) throw new Error('Expected appendAll');
    const call = await serve({ databaseRowsStore: store });
    const { db, rows } = await seedDatabase(call, ws);
    const first = must(rows[0]);
    const second = must(rows[1]);
    await appendAll.call(base, ALICE, ws, first.pageId, [Buffer.from('one')]);
    await appendAll.call(base, ALICE, ws, second.pageId, [Buffer.from('two')]);
    const failing: PageUpdatesStore = {
      replay: (uid, w, pid, after, limit) => {
        if (pid === first.pageId) throw new Error('source content failed');
        return base.replay(uid, w, pid, after, limit);
      },
      append: base.append.bind(base),
      appendAll: appendAll.bind(base),
    };
    const failingCall = await serve({ databaseRowsStore: store, pageUpdatesStore: failing });
    const reply = await failingCall('POST', dupPath(ws, db.id));
    expect(reply.status, reply.text).toBe(500);
    expect(codeOf(reply.json)).toBe('duplicate_content_failed');
    const listDatabases = store.listDatabases;
    if (listDatabases === undefined) throw new Error('Expected listDatabases');
    const copy = (await listDatabases.call(store, ALICE, ws)).find(
      (database) => database.title === 'Copy of Tasks',
    );
    if (copy === undefined) throw new Error('Missing duplicated database');
    const message = (reply.json as { error: { message: string } }).error.message;
    expect(message).toContain(copy.id);
    expect(message).toContain('incomplete');
    expect(
      (await base.replay(ALICE, ws, first.pageId, '0', 100)).updates.map((u) => u.update),
    ).toEqual([Buffer.from('one').toString('base64')]);
    expect(
      (await base.replay(ALICE, ws, second.pageId, '0', 100)).updates.map((u) => u.update),
    ).toEqual([Buffer.from('two').toString('base64')]);
  });

  it('fails explicitly when writing row page content fails', async () => {
    const ws = randomUUID();
    const store = createInMemoryDatabaseRowsStore({
      workspaces: [{ id: ws, memberIds: [ALICE] }],
    });
    const base = createInMemoryPageUpdatesStore();
    const appendAll = base.appendAll;
    if (appendAll === undefined) throw new Error('Expected appendAll');
    const call = await serve({ databaseRowsStore: store });
    const { db, rows } = await seedDatabase(call, ws);
    const first = must(rows[0]);
    const second = must(rows[1]);
    await appendAll.call(base, ALICE, ws, first.pageId, [Buffer.from('one')]);
    await appendAll.call(base, ALICE, ws, second.pageId, [Buffer.from('two')]);
    let appendCalls = 0;
    const failing: PageUpdatesStore = {
      replay: base.replay.bind(base),
      append: base.append.bind(base),
      appendAll: async (uid, w, pid, buffers) => {
        appendCalls += 1;
        if (appendCalls === 2) throw new Error('target content failed');
        return appendAll.call(base, uid, w, pid, buffers);
      },
    };
    const failingCall = await serve({ databaseRowsStore: store, pageUpdatesStore: failing });
    const reply = await failingCall('POST', dupPath(ws, db.id));
    expect(reply.status, reply.text).toBe(500);
    expect(codeOf(reply.json)).toBe('duplicate_content_failed');
    const listDatabases = store.listDatabases;
    if (listDatabases === undefined) throw new Error('Expected listDatabases');
    const copy = (await listDatabases.call(store, ALICE, ws)).find(
      (database) => database.title === 'Copy of Tasks',
    );
    if (copy === undefined) throw new Error('Missing duplicated database');
    const message = (reply.json as { error: { message: string } }).error.message;
    expect(message).toContain(copy.id);
    const copiedRows = (
      (await failingCall('GET', rowsPath(ws, copy.dataSourceId))).json as {
        rows: DatabaseRowDto[];
      }
    ).rows;
    for (const copied of copiedRows) {
      const content = await base.replay(ALICE, ws, copied.pageId, '0', 100);
      if (copied.values['Name'] === 'One') {
        expect(content.updates.map((u) => u.update)).toEqual([
          Buffer.from('one').toString('base64'),
        ]);
      } else {
        expect(content.updates).toEqual([]);
      }
    }
    expect(
      (await base.replay(ALICE, ws, first.pageId, '0', 100)).updates.map((u) => u.update),
    ).toEqual([Buffer.from('one').toString('base64')]);
    expect(
      (await base.replay(ALICE, ws, second.pageId, '0', 100)).updates.map((u) => u.update),
    ).toEqual([Buffer.from('two').toString('base64')]);
  });

  it('copies relation links and formula/rollup configs', async () => {
    const ws = randomUUID();
    const store = createInMemoryDatabaseRowsStore({
      workspaces: [{ id: ws, memberIds: [ALICE] }],
    });
    const call = await serve({ databaseRowsStore: store });
    const targetDb = (
      await call('POST', dbPath(ws), {
        title: 'Targets',
        properties: [{ name: 'Name', type: 'title' }],
      })
    ).json as CreatedDatabaseDto;
    const targetRow = (
      await call('POST', rowsPath(ws, targetDb.dataSourceId), { values: { Name: 'target' } })
    ).json as DatabaseRowDto;
    const sourceDb = (
      await call('POST', dbPath(ws), {
        title: 'Source',
        properties: [
          { name: 'Name', type: 'title' },
          {
            name: 'Ref',
            type: 'relation',
            config: { dataSourceId: targetDb.dataSourceId, limit: 'one' },
          },
          {
            name: 'Count',
            type: 'rollup',
            config: { relation: 'Ref', property: 'Name', function: 'count_values' },
          },
          { name: 'Formula', type: 'formula', config: { expression: 'prop("Name")' } },
        ],
      })
    ).json as CreatedDatabaseDto;
    const sourceRow = (
      await call('POST', rowsPath(ws, sourceDb.dataSourceId), {
        values: { Name: 'row', Ref: [targetRow.id] },
      })
    ).json as DatabaseRowDto;
    const reply = await call('POST', dupPath(ws, sourceDb.id));
    expect(reply.status, reply.text).toBe(201);
    const copy = reply.json as CreatedDatabaseDto & { copiedRows: number; skipped: number };
    expect(copy.properties.map((p) => p.config)).toEqual(sourceDb.properties.map((p) => p.config));
    const copiedRows = (
      (await call('GET', rowsPath(ws, copy.dataSourceId))).json as { rows: DatabaseRowDto[] }
    ).rows;
    expect(copiedRows).toHaveLength(1);
    expect(copiedRows[0]?.values['Ref']).toEqual({
      items: [{ rowId: targetRow.id, title: 'target' }],
      hiddenCount: 0,
    });
    expect(copiedRows[0]?.values['Count']).toEqual({ type: 'number', value: 1 });
    expect(copiedRows[0]?.values['Formula']).toEqual({ type: 'text', value: 'row' });
    const original = await call('GET', `${rowsPath(ws, sourceDb.dataSourceId)}/${sourceRow.id}`);
    expect(original.status).toBe(200);
  });

  it('direct store call returns the internal result shape', async () => {
    const ws = randomUUID();
    const store = createInMemoryDatabaseRowsStore({
      workspaces: [{ id: ws, memberIds: [ALICE] }],
    });
    const db = await store.createDatabase(ALICE, ws, {
      title: 'Tasks',
      properties: [{ name: 'Name', type: 'title' }],
    });
    await store.addRow(ALICE, ws, db.dataSourceId, { Name: 'a' });
    const duplicateDatabase = store.duplicateDatabase;
    if (duplicateDatabase === undefined) throw new Error('Expected duplicateDatabase');
    const result: DuplicateDatabaseResult = await duplicateDatabase.call(store, ALICE, ws, db.id);
    expect(result.copiedRows).toBe(1);
    expect(result.skipped).toBe(0);
    expect(result.pageCopies).toHaveLength(1);
    expect(result.database.title).toBe('Copy of Tasks');
  });
});
