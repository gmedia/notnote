import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { afterEach, expect, it } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import type { DatabaseRowsStore } from '../src/database-rows';
import {
  DATABASE_PROPERTY_TYPES,
  NUMBER_FORMATS,
  OPTION_COLORS,
  parsePropertyConfigBody,
  readPropertyConfig,
  validateAddPropertyInput,
  validateCreateDatabaseInput,
  validatePropertyConfig,
} from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import { createApiServer } from '../src/server';
import {
  CONFIG_CASES,
  CONFIG_FILTERS,
  CONFIG_PROPS,
  CONFIG_ROWS,
  CONFIG_START,
  applyCase,
  configState,
} from './property-config-cases';

const ALICE = resolveStubUserId('config-alice');
const READER = resolveStubUserId('config-reader');
const NUL = String.fromCharCode(0);
const OPTION_TYPES = ['select', 'status', 'multi_select'] as const;
const option = (name: string, color = 'default') => ({ name, color });
const numbered = (count: number) => Array.from({ length: count }, (_, i) => option('o' + i));
const invalid = expect.objectContaining({ code: 'invalid_body' }) as Error;

type Reply = { status: number; allow: string | null; json: unknown; code: unknown };
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

const text = (body: unknown) => (typeof body === 'string' ? body : JSON.stringify(body));
async function serve(databaseRowsStore: DatabaseRowsStore) {
  const server = createApiServer({ databaseRowsStore });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('No TCP address');
  return async (method: string, path: string, body?: unknown, user = ALICE): Promise<Reply> => {
    const res = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method,
      headers: user === '' ? {} : { authorization: 'Bearer stub:' + user },
      ...(body === undefined ? {} : { body: text(body) }),
    });
    const json: unknown = res.status === 204 ? undefined : await res.json();
    const error = (json as { error?: { code?: string } | string } | undefined)?.error;
    const code = typeof error === 'object' ? error.code : error;
    return { status: res.status, allow: res.headers.get('allow'), json, code };
  };
}

async function seeded() {
  const ws = randomUUID();
  const store = createInMemoryDatabaseRowsStore({
    workspaces: [{ id: ws, memberIds: [ALICE, READER] }],
  }) as Required<DatabaseRowsStore> & ReturnType<typeof createInMemoryDatabaseRowsStore>;
  const input = validateCreateDatabaseInput({ title: 'DB', properties: CONFIG_PROPS });
  const db = await store.createDatabase(ALICE, ws, input);
  const target = [ALICE, ws, db.dataSourceId] as const;
  const src = `/v1/workspaces/${ws}/data-sources/${db.dataSourceId}`;
  const configs = async () =>
    Object.fromEntries(
      (await store.listDataSourceProperties(...target)).map((p) => [p.name, p.config]),
    );
  return { store, ws, db, target, src, configs };
}

it('accepts only options for select, status and multi_select', () => {
  for (const type of OPTION_TYPES) {
    const all = { options: OPTION_COLORS.map((color) => option(color, color)) };
    const edges = [' a ', 'x'.repeat(200), '\u{1F600}', 'A', 'a'].map((name) => option(name));
    for (const config of [all, { options: [] }, { options: edges }, { options: numbered(200) }])
      expect(validatePropertyConfig(type, config)).toEqual(config);
    const names = ['', '  ', 'x'.repeat(201), 'a' + NUL, 'a\ud800', '\udc00', 5, null];
    for (const config of [
      ...[undefined, null, [], 'options', {}, { format: 'plain' }],
      ...[{ options: null }, { options: {} }, { options: [], format: 'plain' }],
      ...['a', null, { name: 'a' }, { color: 'red' }].map((item) => ({ options: [item] })),
      { options: [{ ...option('a'), id: 1 }] },
      { options: [option('a', 'Red')] },
      { options: [option('a', 'cyan')] },
      { options: [option('a'), option('a', 'red')] },
      { options: numbered(201) },
      ...names.map((name) => ({ options: [{ name, color: 'red' }] })),
    ])
      expect(() => validatePropertyConfig(type, config), JSON.stringify(config)).toThrow(invalid);
  }
});

it('accepts only a known format for number and only {} for types without settings', () => {
  for (const format of NUMBER_FORMATS)
    expect(validatePropertyConfig('number', { format })).toEqual({ format });
  for (const config of [null, [], {}, { format: 'PLAIN' }, { format: 1 }, { options: [] }])
    expect(() => validatePropertyConfig('number', config)).toThrow(invalid);
  expect(() => validatePropertyConfig('number', { format: 'usd', options: [] })).toThrow(invalid);
  for (const type of DATABASE_PROPERTY_TYPES) {
    if (type === 'number' || type === 'relation' || OPTION_TYPES.some((known) => known === type))
      continue;
    expect(validatePropertyConfig(type, {})).toEqual({});
    for (const config of [null, [], { options: [] }, { format: 'plain' }, { x: 1 }])
      expect(() => validatePropertyConfig(type, config), type).toThrow(invalid);
  }
});

it('checks renames and removeFromRows', () => {
  const options = [option('a'), option('b')];
  const renames = [{ from: 'b', to: 'a' }];
  const change = parsePropertyConfigBody('status', { options, renames, removeFromRows: true });
  expect(change.config).toEqual({ options });
  expect([...change.renames]).toEqual([['b', 'a']]);
  expect(change.removeFromRows).toBe(true);
  const bad = ['a', { from: 'b' }, { ...renames[0], color: 'red' }, { from: 1, to: 'a' }];
  const lists = [null, {}, ...bad.map((item) => [item]), [{ from: 'a', to: 'missing' }]];
  const twice = [{ from: 'b', to: 'b' }].concat({ from: 'c', to: 'a' });
  const badLists = [...lists, ...twice.map((item) => [...renames, item])].map((list) => {
    return { renames: list };
  });
  const badFlags = [{ removeFromRows: 'true' }, { removeFromRows: null }, { remove: true }];
  for (const extra of [...badLists, ...badFlags])
    expect(() => parsePropertyConfigBody('select', { options, ...extra })).toThrow(invalid);
  for (const extra of [{ renames: [] }, { removeFromRows: true }]) {
    expect(() => parsePropertyConfigBody('number', { format: 'usd', ...extra })).toThrow(invalid);
    expect(() => parsePropertyConfigBody('text', extra)).toThrow(invalid);
  }
});

it('reads the options of a column that never stored any from its rows, sorted by name', () => {
  const used = ['b', 'a', 'B', 'b'];
  expect(readPropertyConfig('select', {}, used)).toEqual({
    options: ['B', 'a', 'b'].map((n) => option(n)),
  });
  const stored = { options: [option('z', 'red')] };
  expect(readPropertyConfig('select', stored, used)).toEqual(stored);
  expect(readPropertyConfig('select', { options: [] }, used)).toEqual({ options: [] });
  expect(readPropertyConfig('number', {})).toEqual({ format: 'plain' });
  expect(readPropertyConfig('text', {}, used)).toEqual({});
});

it('takes a config for new columns and databases', () => {
  const config = { options: [option('a', 'red')] };
  const column = { name: 'S', type: 'select', config };
  expect(validateAddPropertyInput({ ...column, name: ' S ' })).toEqual(column);
  const bad = { name: 'S', type: 'select', config: { format: 'usd' } };
  expect(() => validateAddPropertyInput(bad)).toThrow(invalid);
  const properties = [{ name: 'T', type: 'title' }, bad];
  expect(() => validateCreateDatabaseInput({ title: 'DB', properties })).toThrow(invalid);
});

it('runs the shared cases', async () => {
  const { store, target, src, configs } = await seeded();
  const call = await serve(store);
  for (const values of CONFIG_ROWS) await store.addRow(...target, values);
  const config = { filters: [...CONFIG_FILTERS], sorts: [] };
  const view = await store.createView(...target, { name: 'V', config });
  const expected = configState();
  expect(await configs()).toEqual(expected.configs);

  for (const change of CONFIG_CASES) {
    const { title, column, body, status, result } = change;
    const reply = await call('PUT', `${src}/properties/${column}/config`, body);
    expect(reply.status, title).toBe(status);
    if (status === 200) {
      expect(reply.json, title).toMatchObject({ name: column, config: result });
      expect(Object.keys(reply.json as object)).toEqual(['name', 'type', 'position', 'config']);
    } else expect(reply.code, title).toBe(result);
    applyCase(expected, change);
    const { filters } = (await store.getView(...target, view.id)).config;
    const rows = store.snapshot().rows.map((row) => row.values);
    expect({ configs: await configs(), rows, filters }, title).toEqual(expected);
  }
});

it('keeps the configs when columns are renamed, reordered and deleted', async () => {
  const { store, target, configs } = await seeded();
  await store.addRow(...target, { Stage: 'late', Tags: ['y'] });
  const { Stage, Tags, N, config } = await configs();
  await store.renameProperty(...target, 'Stage', { name: 'S' });
  await store.reorderProperties(...target, { names: ['N', 'config', 'S', 'Tags', 'T'] });
  await store.deleteProperty(...target, 'config');
  expect(await configs()).toEqual({ T: {}, S: Stage, Tags, N });
  expect(config).toEqual(CONFIG_START['config']);
});

it('keeps the routes of a column named config', async () => {
  const { store, src } = await seeded();
  const call = await serve(store);
  const renamed = await call('PATCH', src + '/properties/config', { name: 'a/config' });
  expect(renamed.json).toMatchObject({ name: 'a/config', config: CONFIG_START['config'] });
  const slash = `${src}/properties/${encodeURIComponent('a/config')}`;
  expect((await call('PUT', slash + '/config', { options: [] })).status).toBe(200);
  expect((await call('PATCH', slash, { name: 'config' })).status).toBe(200);
  expect((await call('DELETE', src + '/properties/config')).status).toBe(204);
  const wrong = await call('DELETE', src + '/properties/Stage/config');
  expect([wrong.status, wrong.allow]).toEqual([405, 'PUT']);
});

it('checks auth, IDs, JSON, membership, access and the column before the config', async () => {
  const { store, ws, db, src } = await seeded();
  const call = await serve(store);
  const path = src + '/properties/Stage/config';
  const missing = `/v1/workspaces/${ws}/data-sources/${randomUUID()}/properties/Stage/config`;
  const outcome = async (at: string, body: unknown, user?: string) => {
    const { status, code } = await call('PUT', at, body, user);
    return [status, code];
  };
  const before = store.snapshot();
  for (const [at, body, user, status, code] of [
    [path, '{', '', 401, 'invalid_token'],
    [path.replace(ws, 'x'), '{', ALICE, 400, 'invalid_workspace_id'],
    [path.replace(db.dataSourceId, 'x'), '{', ALICE, 400, 'invalid_data_source_id'],
    ...['{', '[]', '""', ' '].map(
      (bad) => [missing, bad, 'stranger', 400, 'invalid_body'] as const,
    ),
    [src + '/properties/%zz/config', {}, ALICE, 400, 'invalid_body'],
    [missing, {}, 'stranger', 404, 'workspace_not_found'],
    [missing, {}, ALICE, 404, 'data_source_not_found'],
    [src + '/properties/Gone/config', {}, ALICE, 404, 'property_not_found'],
  ] as const)
    expect(await outcome(at, body, user), at + String(body)).toEqual([status, code]);
  for (const [level, expected] of [
    ['none', [404, 'data_source_not_found']],
    ['comment', [403, 'forbidden']],
    ['edit', [400, 'invalid_body']],
  ] as const) {
    await store.putDatabaseGrant(ALICE, ws, db.id, READER, level);
    expect(await outcome(path, {}, READER), level).toEqual(expected);
  }
  expect(store.snapshot()).toEqual(before);

  const { createDatabase, addRow, listRows } = store;
  const old = await serve({ createDatabase, addRow, listRows });
  expect((await old('PUT', path, { options: [] })).code).toBe('property_not_found');
});

const names = (config: unknown) =>
  (config as { options: Array<{ name: string }> }).options.map(({ name }) => name);

it('adds new names to the end in every way to write a row, and each name once', async () => {
  const { store, target, configs } = await seeded();
  const first = await store.addRow(...target, { T: 'a', Stage: 'b2', Tags: ['q', 'p'] });
  await store.updateRow(...target, first.id, { values: { Stage: 'b1' } });
  await store.bulkAddRows(...target, {
    items: [{ values: { Stage: 'b3' } }, { values: { Stage: 'b3', Tags: ['p', 'o'] } }],
  });
  const items = [{ rowId: first.id, values: { Stage: 'b4', config: 'open' } }];
  await store.bulkUpdateRows(...target, { items });
  await store.duplicateRow(...target, first.id);
  const { Stage, Tags, config } = await configs();
  expect(names(Stage)).toEqual(['open', 'done', 'b2', 'b1', 'b3', 'b4']);
  expect(names(Tags)).toEqual(['q', 'p', 'o']);
  expect(config).toEqual(CONFIG_START['config']);
});

it('adds nothing when the write fails', async () => {
  const { store, target, configs } = await seeded();
  const row = await store.addRow(...target, { T: 'a' });
  const before = await configs();
  const items = [{ values: { Stage: 'new' } }, { values: { N: 'x' } }];
  await expect(store.bulkAddRows(...target, { items })).rejects.toThrow(invalid);
  const patches = [row.id, randomUUID()].map((rowId) => ({ rowId, values: { Stage: 'new' } }));
  await expect(store.bulkUpdateRows(...target, { items: patches })).rejects.toThrow();
  await expect(store.addRow(...target, { Stage: 'new', N: 'x' })).rejects.toThrow(invalid);
  expect(await configs()).toEqual(before);
});

it('accepts a new value after 200 options, and returns copies of the stored ones', async () => {
  const { store, target, configs } = await seeded();
  const config = { options: numbered(200) };
  await store.updatePropertyConfig(...target, 'Stage', config);
  await store.addRow(...target, { Stage: 'one more' });
  const { Stage } = await configs();
  expect(names(Stage)).toEqual([...names(config), 'one more']);
  (Stage as { options: unknown[] }).options.pop();
  expect(names((await configs())['Stage'])).toHaveLength(201);
});
