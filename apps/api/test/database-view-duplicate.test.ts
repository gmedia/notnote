import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { afterEach, expect, it } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import { serializeDatabaseViewJson } from '../src/database-rows';
import type { CreatedDatabaseDto, DatabaseRowsStore, DatabaseViewDto } from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import {
  createPostgresDatabaseRowsStore,
  DATA_SOURCE_ID_SQL,
  DATA_SOURCE_PROPERTIES_SQL,
  INSERT_VIEW_SQL,
  NEXT_VIEW_POSITION_SQL,
  SELECT_VIEW_SQL,
  VIEW_NAME_CONFLICT_SQL,
} from '../src/postgres-database-rows-store';
import { LOCK_WORKSPACE_SQL, MEMBERSHIP_SQL } from '../src/postgres-store';
import { createApiServer, runServer } from '../src/server';

type Res = { status: number; headers: Headers; text: string; json: unknown };
type RawRow = Record<string, unknown>;
const TOK_A = 'Bearer stub:view-dup-alice';
const TOK_B = 'Bearer stub:view-dup-bob';
const SUBJ_A = 'view-dup-alice';
const USER_A = resolveStubUserId(SUBJ_A);
const USER_B = resolveStubUserId('view-dup-bob');
const VIEW_KEYS = ['config', 'dataSourceId', 'id', 'name', 'position'];
const PROPS = [
  { name: 'Name', type: 'title' as const },
  { name: 'Notes', type: 'text' as const },
  { name: 'Score', type: 'number' as const },
  { name: 'Done', type: 'checkbox' as const },
];
const servers: Server[] = [];

afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    if (s.listening) await new Promise((r) => s.close(r));
  }
});

async function start(options: Parameters<typeof createApiServer>[0] = {}): Promise<string> {
  const server = createApiServer(options);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('No TCP address');
  return `http://127.0.0.1:${addr.port}`;
}

async function withServer(
  databaseRowsStore: DatabaseRowsStore,
  fn: (base: string) => Promise<void>,
): Promise<void> {
  const signals = new EventEmitter();
  let out = '';
  let err = '';
  const done = runServer({
    env: { API_HOST: '127.0.0.1', API_PORT: '0' },
    signals,
    stdout: {
      write: (s: string) => {
        out += s;
      },
    },
    stderr: {
      write: (s: string) => {
        err += s;
      },
    },
    stopLimitMs: 2_000,
    databaseRowsStore,
  });
  try {
    let base = '';
    for (let i = 0; i < 200 && base === ''; i += 1) {
      const line = out.split('\n').find((l) => l.startsWith('Listening on http://'));
      base = line === undefined ? '' : line.slice('Listening on '.length).trim();
      if (base === '') await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(base).not.toBe('');
    await fn(base);
  } finally {
    if (signals.listenerCount('SIGTERM') > 0) signals.emit('SIGTERM');
    expect(await done).toBe(0);
    expect(err).toBe('');
  }
}

async function api(
  base: string,
  method: string,
  path: string,
  token?: string,
  body?: unknown,
): Promise<Res> {
  const headers: Record<string, string> = token === undefined ? {} : { authorization: token };
  const payload = body === undefined ? undefined : JSON.stringify(body);
  if (payload !== undefined) headers['content-type'] = 'application/json';
  const sendBody = method !== 'GET' && method !== 'HEAD' ? payload : undefined;
  const res = await fetch(base + path, {
    method,
    headers,
    ...(sendBody === undefined ? {} : { body: sendBody }),
  });
  const text = await res.text();
  const json: unknown = text === '' ? undefined : JSON.parse(text);
  return { status: res.status, headers: res.headers, text, json };
}

const viewsPath = (ws: string, ds: string): string =>
  `/v1/workspaces/${ws}/data-sources/${ds}/views`;
const itemPath = (ws: string, ds: string, viewId: string): string =>
  `${viewsPath(ws, ds)}/${viewId}`;
const dupPath = (ws: string, ds: string, viewId: string): string =>
  `${itemPath(ws, ds, viewId)}/duplicate`;
const codeOf = (j: unknown): string =>
  (j as { error?: { code?: string } } | undefined)?.error?.code ?? '';
const viewsOf = (j: unknown): DatabaseViewDto[] => (j as { views: DatabaseViewDto[] }).views;

async function expectError(pr: Promise<Res>, status: number, code: string): Promise<Res> {
  const r = await pr;
  expect(r.status, r.text).toBe(status);
  expect(codeOf(r.json)).toBe(code);
  return r;
}

async function makeDatabase(base: string, ws: string, title: string): Promise<CreatedDatabaseDto> {
  const r = await api(base, 'POST', `/v1/workspaces/${ws}/databases`, TOK_A, {
    title,
    properties: PROPS,
  });
  expect(r.status, r.text).toBe(201);
  return r.json as CreatedDatabaseDto;
}

function seededStore(): { wsA: string; store: ReturnType<typeof createInMemoryDatabaseRowsStore> } {
  const wsA = randomUUID();
  const store = createInMemoryDatabaseRowsStore({
    workspaces: [{ id: wsA, memberIds: [USER_A] }],
  });
  return { wsA, store };
}

it('duplicates with stored config at next data source positions and independent copies', async () => {
  const { wsA, store } = seededStore();
  await withServer(store, async (base) => {
    const dbA = await makeDatabase(base, wsA, 'Tasks A');
    const dsA = dbA.dataSourceId;
    const config = {
      filters: [
        { prop: 'Score', op: 'gte', value: '5' },
        { prop: 'Done', op: 'eq', value: 'true' },
      ],
      sorts: [{ prop: 'Name', order: 'desc' }],
    };
    const srcRes = await api(base, 'POST', viewsPath(wsA, dsA), TOK_A, {
      name: '  Source view  ',
      config,
    });
    expect(srcRes.status, srcRes.text).toBe(201);
    const source = srcRes.json as DatabaseViewDto;
    expect(source.position).toBe(0);

    const midRes = await api(base, 'POST', viewsPath(wsA, dsA), TOK_A, { name: 'Middle view' });
    expect(midRes.status, midRes.text).toBe(201);
    const middle = midRes.json as DatabaseViewDto;
    expect(middle.position).toBe(1);

    const c1Res = await api(base, 'POST', dupPath(wsA, dsA, source.id), TOK_A, {
      name: 'Copy one',
    });
    expect(c1Res.status, c1Res.text).toBe(201);
    expect(c1Res.headers.get('cache-control')).toBe('no-store');
    const copy1 = c1Res.json as DatabaseViewDto;
    expect(Object.keys(copy1).sort()).toEqual(VIEW_KEYS);
    expect(copy1.id).not.toBe(source.id);
    expect(copy1.dataSourceId).toBe(dsA);
    expect(copy1.name).toBe('Copy one');
    expect(copy1.config).toEqual(source.config);
    expect(copy1.position).toBe(2);

    const c2Res = await api(base, 'POST', dupPath(wsA, dsA, source.id), TOK_A, {
      name: '  Copy two  ',
    });
    expect(c2Res.status, c2Res.text).toBe(201);
    const copy2 = c2Res.json as DatabaseViewDto;
    expect(copy2.id).not.toBe(source.id);
    expect(copy2.id).not.toBe(copy1.id);
    expect(copy2.name).toBe('Copy two');
    expect(copy2.config).toEqual(source.config);
    expect(copy2.position).toBe(3);

    const listRes = await api(base, 'GET', viewsPath(wsA, dsA), TOK_A);
    expect(listRes.status).toBe(200);
    const listed = viewsOf(listRes.json);
    expect(listed.map((v) => v.position)).toEqual([0, 1, 2, 3]);
    expect(listed.map((v) => v.id)).toEqual([source.id, middle.id, copy1.id, copy2.id]);
    expect(listed.map((v) => v.name)).toEqual([
      'Source view',
      'Middle view',
      'Copy one',
      'Copy two',
    ]);

    const put1 = await api(base, 'PUT', itemPath(wsA, dsA, copy1.id), TOK_A, {
      name: 'Copy one edited',
      config: { filters: [{ prop: 'Notes', op: 'contains', value: 'changed' }], sorts: [] },
    });
    expect(put1.status, put1.text).toBe(200);
    const put2 = await api(base, 'PUT', itemPath(wsA, dsA, copy2.id), TOK_A, {
      name: 'Copy two renamed',
    });
    expect(put2.status, put2.text).toBe(200);

    const srcAfter = await api(base, 'GET', itemPath(wsA, dsA, source.id), TOK_A);
    expect(srcAfter.status).toBe(200);
    expect(srcAfter.json).toEqual(source);
    const copy2After = await api(base, 'GET', itemPath(wsA, dsA, copy2.id), TOK_A);
    expect((copy2After.json as DatabaseViewDto).config).toEqual(source.config);

    const copy3 = await store.duplicateView!(
      USER_A,
      wsA.toUpperCase(),
      dsA.toUpperCase(),
      source.id,
      {
        name: 'Direct store copy',
      },
    );
    expect(copy3.position).toBe(4);
    const firstFilter = copy3.config.filters[0];
    if (firstFilter !== undefined) Object.assign(firstFilter, { value: '999' });
    Object.assign(copy3, { name: 'Mutated locally' });
    const directStored = await store.getView!(USER_A, wsA, dsA, copy3.id);
    expect(directStored.name).toBe('Direct store copy');
    expect(directStored.config).toEqual(source.config);
    const srcFinal = await store.getView!(USER_A, wsA, dsA, source.id);
    expect(srcFinal).toEqual(source);
  });
});

it('enforces per-data-source unique trimmed name including source own name without partial rows', async () => {
  const { wsA, store } = seededStore();
  await withServer(store, async (base) => {
    const dbA = await makeDatabase(base, wsA, 'DB A');
    const dbB = await makeDatabase(base, wsA, 'DB B');
    const dsA = dbA.dataSourceId;
    const dsB = dbB.dataSourceId;
    const source = (await api(base, 'POST', viewsPath(wsA, dsA), TOK_A, { name: 'Original' }))
      .json as DatabaseViewDto;
    const other = (await api(base, 'POST', viewsPath(wsA, dsA), TOK_A, { name: 'Other name' }))
      .json as DatabaseViewDto;
    const bSource = (await api(base, 'POST', viewsPath(wsA, dsB), TOK_A, { name: 'Original' }))
      .json as DatabaseViewDto;

    for (const name of ['Original', '  Original  ', 'Other name']) {
      await expectError(
        api(base, 'POST', dupPath(wsA, dsA, source.id), TOK_A, { name }),
        409,
        'view_name_conflict',
      );
    }
    const listA = viewsOf((await api(base, 'GET', viewsPath(wsA, dsA), TOK_A)).json);
    expect(listA.map((v) => v.id)).toEqual([source.id, other.id]);
    const listB = viewsOf((await api(base, 'GET', viewsPath(wsA, dsB), TOK_A)).json);
    expect(listB).toEqual([bSource]);

    const bDup = await api(base, 'POST', dupPath(wsA, dsB, bSource.id), TOK_A, {
      name: 'Other name',
    });
    expect(bDup.status, bDup.text).toBe(201);
    expect((bDup.json as DatabaseViewDto).position).toBe(1);

    const nextOk = await api(base, 'POST', dupPath(wsA, dsA, source.id), TOK_A, {
      name: 'Original copy',
    });
    expect(nextOk.status, nextOk.text).toBe(201);
    expect((nextOk.json as DatabaseViewDto).position).toBe(2);
    expect(viewsOf((await api(base, 'GET', viewsPath(wsA, dsA), TOK_A)).json)).toHaveLength(3);
  });
});

it('rejects cross-DS source, missing source, bad bodies, non-member, 401, 405, and bad UUIDs', async () => {
  const { wsA, store } = seededStore();
  const dbA = await store.createDatabase(USER_A, wsA, { title: 'DB A', properties: PROPS });
  const dbB = await store.createDatabase(USER_A, wsA, { title: 'DB B', properties: PROPS });
  const dsA = dbA.dataSourceId;
  const dsB = dbB.dataSourceId;
  const viewA = await store.createView!(USER_A, wsA, dsA, {
    name: 'Secret source',
    config: { filters: [{ prop: 'Notes', op: 'contains', value: 'needle' }] },
  });
  await store.createView!(USER_A, wsA, dsB, { name: 'Existing in B' });

  await withServer(store, async (base) => {
    const aBefore = viewsOf((await api(base, 'GET', viewsPath(wsA, dsA), TOK_A)).json);
    const bBefore = viewsOf((await api(base, 'GET', viewsPath(wsA, dsB), TOK_A)).json);
    expect(aBefore).toHaveLength(1);
    expect(bBefore).toHaveLength(1);

    const cross = await expectError(
      api(base, 'POST', dupPath(wsA, dsB, viewA.id), TOK_A, { name: 'Cross copy' }),
      404,
      'view_not_found',
    );
    expect(cross.text).not.toContain('Secret source');
    expect(viewsOf((await api(base, 'GET', viewsPath(wsA, dsB), TOK_A)).json)).toEqual(bBefore);

    await expectError(
      api(base, 'POST', dupPath(wsA, dsA, randomUUID()), TOK_A, { name: 'Missing' }),
      404,
      'view_not_found',
    );

    for (const body of [
      {},
      { config: {} },
      { name: '' },
      { name: '   ' },
      { name: '', config: {} },
      { name: 'x', extra: 1 },
      { name: 'x', config: {} },
      { name: 'x', config: { filters: [], sorts: [] } },
      { name: 'x'.repeat(101) },
      { name: 42 },
      { name: 'a\0b' },
      { name: 'bad\ud800' },
    ]) {
      await expectError(
        api(base, 'POST', dupPath(wsA, dsA, viewA.id), TOK_A, body),
        400,
        'invalid_body',
      );
    }

    await expectError(
      api(base, 'POST', dupPath(wsA, dsA, viewA.id), TOK_B, { name: 'Non-member copy' }),
      404,
      'workspace_not_found',
    );
    const unauth = await expectError(
      api(base, 'POST', dupPath(wsA, dsA, viewA.id), undefined, { name: 'No auth' }),
      401,
      'invalid_token',
    );
    expect(unauth.headers.get('www-authenticate')).toBe('Bearer');

    for (const method of ['GET', 'PUT', 'DELETE']) {
      const r = await api(base, method, dupPath(wsA, dsA, viewA.id), TOK_A, { name: 'Wrong' });
      expect(r.status, r.text).toBe(405);
      expect(r.headers.get('allow')).toBe('POST');
    }

    await expectError(
      api(base, 'POST', dupPath('bad-ws', dsA, viewA.id), TOK_A, { name: 'Bad ws' }),
      400,
      'invalid_workspace_id',
    );
    await expectError(
      api(base, 'POST', dupPath(wsA, 'bad-ds', viewA.id), TOK_A, { name: 'Bad ds' }),
      400,
      'invalid_data_source_id',
    );
    await expectError(
      api(base, 'POST', dupPath(wsA, dsA, 'bad-view'), TOK_A, { name: 'Bad view' }),
      400,
      'invalid_body',
    );

    expect(viewsOf((await api(base, 'GET', viewsPath(wsA, dsA), TOK_A)).json)).toEqual(aBefore);
    expect(viewsOf((await api(base, 'GET', viewsPath(wsA, dsB), TOK_A)).json)).toEqual(bBefore);
    await expect(
      store.duplicateView!(USER_B, wsA, dsA, viewA.id, { name: 'X' }),
    ).rejects.toMatchObject({ code: 'workspace_not_found' });
  });
});

function fakeDupPgPool(
  opts: {
    member?: boolean;
    dup?: boolean;
    sourceRows?: RawRow[];
    nextPosition?: unknown;
  } = {},
) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const releases: boolean[] = [];
  const client = {
    query: async (sql: string, params: unknown[] = []): Promise<{ rows: RawRow[] }> => {
      queries.push({ sql, params });
      if (sql === MEMBERSHIP_SQL) return { rows: (opts.member ?? true) ? [{ ok: 1 }] : [] };
      if (sql === DATA_SOURCE_ID_SQL) return { rows: [{ id: params[1] }] };
      if (sql === DATA_SOURCE_PROPERTIES_SQL) {
        return {
          rows: [
            { name: 'Name', type: 'title' },
            { name: 'Score', type: 'number' },
          ],
        };
      }
      if (sql === LOCK_WORKSPACE_SQL) return { rows: [{ id: params[0] }] };
      if (sql === SELECT_VIEW_SQL) return { rows: opts.sourceRows ?? [] };
      if (sql === VIEW_NAME_CONFLICT_SQL) return { rows: opts.dup ? [{ id: randomUUID() }] : [] };
      if (sql === NEXT_VIEW_POSITION_SQL) return { rows: [{ position: opts.nextPosition ?? 7 }] };
      if (sql === INSERT_VIEW_SQL) {
        const raw = typeof params[3] === 'string' ? params[3] : '';
        return {
          rows: [
            {
              id: randomUUID(),
              data_source_id: params[1],
              name: params[2],
              config: JSON.parse(raw) as unknown,
              config_text: raw,
              position: params[4],
            },
          ],
        };
      }
      return { rows: [] };
    },
    release: (destroy?: boolean) => {
      releases.push(Boolean(destroy));
    },
  };
  return { pool: { connect: async () => client } as unknown as Pool, queries, releases };
}

it('Postgres store duplicateView locks workspace, binds raw config_text, and serializes losslessly', async () => {
  const ws = randomUUID();
  const ds = randomUUID();
  const vid = randomUUID();
  const rawConfig =
    '{"filters":[{"op":"gt","prop":"Score","value":123456789012345678901234567890}],' +
    '"sorts":[],"meta":{"big":' +
    '1' +
    '0'.repeat(400) +
    '}}';
  const answered = rawConfig.slice(0, -1) + ',"layout":{"type":"table"}}';
  const srcRow: RawRow = {
    id: vid,
    data_source_id: ds,
    name: 'Source',
    config: JSON.parse(rawConfig) as unknown,
    config_text: rawConfig,
    position: 3,
  };
  const f = fakeDupPgPool({ sourceRows: [srcRow] });
  const store = createPostgresDatabaseRowsStore({ pool: f.pool });
  const base = await start({ databaseRowsStore: store });
  const res = await api(base, 'POST', dupPath(ws, ds, vid), TOK_A, { name: '  Raw copy  ' });
  expect(res.status, res.text).toBe(201);
  const dto = res.json as DatabaseViewDto;
  expect(dto.name).toBe('Raw copy');
  expect(dto.dataSourceId).toBe(ds);
  expect(dto.position).toBe(7);
  expect(res.text).toBe(
    `{"id":"${dto.id}","dataSourceId":"${ds}","name":"Raw copy","config":${answered},"position":7}`,
  );
  expect(res.text).toContain('123456789012345678901234567890');
  expect(res.text).not.toContain('"big":null');

  const sqls = f.queries.map((q) => q.sql);
  const idx = (s: string): number => sqls.indexOf(s);
  expect(idx(MEMBERSHIP_SQL)).toBeGreaterThan(-1);
  expect(idx(MEMBERSHIP_SQL)).toBeLessThan(idx(DATA_SOURCE_ID_SQL));
  expect(idx(DATA_SOURCE_ID_SQL)).toBeLessThan(idx(LOCK_WORKSPACE_SQL));
  expect(idx(LOCK_WORKSPACE_SQL)).toBeLessThan(idx(SELECT_VIEW_SQL));
  expect(idx(SELECT_VIEW_SQL)).toBeLessThan(idx(VIEW_NAME_CONFLICT_SQL));
  expect(idx(VIEW_NAME_CONFLICT_SQL)).toBeLessThan(idx(NEXT_VIEW_POSITION_SQL));
  expect(idx(NEXT_VIEW_POSITION_SQL)).toBeLessThan(idx(INSERT_VIEW_SQL));
  expect(sqls[sqls.length - 1]).toBe('COMMIT');
  expect(f.releases).toEqual([false]);
  const sel = f.queries.find((q) => q.sql === SELECT_VIEW_SQL);
  expect(sel?.params).toEqual([ws, ds, vid]);
  const ins = f.queries.find((q) => q.sql === INSERT_VIEW_SQL);
  expect(ins?.params).toEqual([ws, ds, 'Raw copy', rawConfig, 7]);

  const directDto = await store.duplicateView!(USER_A, ws, ds, vid, { name: 'Direct' });
  expect(serializeDatabaseViewJson(directDto)).toContain(answered);

  const dupPool = fakeDupPgPool({ sourceRows: [srcRow], dup: true });
  const dupStore = createPostgresDatabaseRowsStore({ pool: dupPool.pool });
  await expect(
    dupStore.duplicateView!(USER_A, ws, ds, vid, { name: 'Source' }),
  ).rejects.toMatchObject({
    code: 'view_name_conflict',
  });
  expect(dupPool.queries.some((q) => q.sql === INSERT_VIEW_SQL)).toBe(false);
  expect(dupPool.queries.at(-1)?.sql).toBe('ROLLBACK');

  const missingPool = fakeDupPgPool({ sourceRows: [] });
  const missingStore = createPostgresDatabaseRowsStore({ pool: missingPool.pool });
  await expect(
    missingStore.duplicateView!(USER_A, ws, ds, vid, { name: 'New' }),
  ).rejects.toMatchObject({ code: 'view_not_found' });
  expect(missingPool.queries.some((q) => q.sql === VIEW_NAME_CONFLICT_SQL)).toBe(false);
  expect(missingPool.queries.some((q) => q.sql === INSERT_VIEW_SQL)).toBe(false);
  expect(missingPool.queries.at(-1)?.sql).toBe('ROLLBACK');

  const nonMemberPool = fakeDupPgPool({ member: false, sourceRows: [srcRow] });
  const nonMemberStore = createPostgresDatabaseRowsStore({ pool: nonMemberPool.pool });
  await expect(
    nonMemberStore.duplicateView!(USER_B, ws, ds, vid, { name: 'Nope' }),
  ).rejects.toMatchObject({ code: 'workspace_not_found' });
  expect(nonMemberPool.queries.some((q) => q.sql === LOCK_WORKSPACE_SQL)).toBe(false);
  expect(nonMemberPool.queries.at(-1)?.sql).toBe('ROLLBACK');

  for (const badBody of [{}, { name: 'X', config: {} }, { name: 'X', extra: 1 }]) {
    const bodyPool = fakeDupPgPool({ sourceRows: [srcRow] });
    const bodyStore = createPostgresDatabaseRowsStore({ pool: bodyPool.pool });
    await expect(bodyStore.duplicateView!(USER_A, ws, ds, vid, badBody)).rejects.toMatchObject({
      code: 'invalid_body',
    });
    expect(bodyPool.queries).toHaveLength(0);
  }

  const badPosPool = fakeDupPgPool({ sourceRows: [srcRow], nextPosition: -1 });
  const badPosStore = createPostgresDatabaseRowsStore({ pool: badPosPool.pool });
  await expect(badPosStore.duplicateView!(USER_A, ws, ds, vid, { name: 'Pos' })).rejects.toThrow();
  expect(badPosPool.queries.some((q) => q.sql === INSERT_VIEW_SQL)).toBe(false);
  expect(badPosPool.queries.at(-1)?.sql).toBe('ROLLBACK');
});
