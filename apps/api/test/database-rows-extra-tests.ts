import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { applyMigrations } from '@notnote/db-engine';
import { Pool } from 'pg';
import { resolveStubUserId, runServer } from '../dist/index.js';
import { MEM_SQL, WS_SQL, countSql, withDb } from '../test-integration/access-server.ts';
import { DELETE_CASES, DELETE_PROPS, DELETE_ROWS, DELETE_VIEWS } from './database-delete-cases.ts';
import { RENAME_CASES, RENAME_START } from './database-rename-cases.ts';

const CNT = 'SELECT count(*)::int AS c FROM ';
const p = (name: string, type: string) => ({ name, type });
type RowDto = { id: string; pageId: string; values: Record<string, unknown> };
const rowsOf = (j: unknown): RowDto[] => (j as { rows: RowDto[] }).rows;
const dbP = (ws: string) => '/v1/workspaces/' + ws + '/databases';
const rp = (ws: string, ds: string) => '/v1/workspaces/' + ws + '/data-sources/' + ds + '/rows';

/**
 * `fetch` for an older test that compares columns in several places. It asserts the exact config of
 * every column, `{}` unless `configs` names it, and then leaves the configs out of the answer.
 */
export function checkingFetch(configs: Readonly<Record<string, object>>): typeof fetch {
  const check = (answer: unknown): unknown => {
    if (Array.isArray(answer)) return answer.map(check);
    if (typeof answer !== 'object' || answer === null) return answer;
    const { config, ...column } = answer as { name: string; config?: unknown };
    if (Object.keys(column).join() !== 'name,type,position')
      return Object.fromEntries(Object.entries(answer).map(([key, item]) => [key, check(item)]));
    assert.deepEqual(config, configs[column.name] ?? {}, 'config of ' + column.name);
    return column;
  };
  return async (...args) => {
    const res = await fetch(...args);
    const text = await res.text();
    return new Response(text === '' ? null : JSON.stringify(check(JSON.parse(text))), res);
  };
}

export function registerDatabaseRowsExtraTests(): void {
  test('database property rename over Postgres RLS', { timeout: 120_000 }, async () => {
    const adminBase = process.env['DATABASE_ADMIN_URL'] ?? '';
    const appBase = process.env['DATABASE_URL'] ?? '';
    assert.ok(adminBase !== '' && appBase !== '', 'DATABASE_URL and DATABASE_ADMIN_URL required');
    const testDb = 'notnote_api_prename_it_' + randomBytes(6).toString('hex');
    const maint = new Pool({ connectionString: adminBase, max: 1 });
    const adminPool = new Pool({ connectionString: withDb(adminBase, testDb), max: 4 });
    const poolErrors: Error[] = [];
    for (const pl of [maint, adminPool]) pl.on('error', (e: Error) => poolErrors.push(e));
    const signals = new EventEmitter();
    const out: string[] = [];
    const errs: string[] = [];
    let done: Promise<number> | undefined;
    const bounded = async <T>(running: Promise<T>, label = 'shutdown'): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(label + ' timed out')), 15_000);
      });
      try {
        return await Promise.race([running, late]);
      } finally {
        clearTimeout(timer);
      }
    };
    try {
      await maint.query('CREATE DATABASE "' + testDb + '" TEMPLATE template0');
      assert.deepEqual(await applyMigrations(adminPool), ['0001', '0002', '0003', '0004', '0005']);
      for (const subj of ['prename-alice', 'prename-bob'])
        await adminPool.query(
          'INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)',
          [resolveStubUserId(subj), 'stub:' + subj, subj],
        );
      const ws = randomUUID();
      await adminPool.query(WS_SQL, [ws, 'PrenameWS', 'itpr-' + ws.slice(0, 8)]);
      await adminPool.query(MEM_SQL, [ws, resolveStubUserId('prename-alice')]);
      const running = runServer({
        env: {
          API_PORT: '0',
          DATABASE_URL: withDb(appBase, testDb),
          DATABASE_ADMIN_URL: withDb(adminBase, testDb),
        },
        signals,
        stdout: { write: (s: string) => void out.push(s) },
        stderr: { write: (s: string) => void errs.push(s) },
        stopLimitMs: 2_000,
      });
      done = running;
      for (let i = 0; i < 200 && !out.join('').includes('Listening on'); i += 1)
        await new Promise((r) => setTimeout(r, 25));
      const url = /Listening on (http:\/\/[^\s]+)/.exec(out.join(''))?.[1] ?? '';
      assert.ok(url !== '', 'server listening URL not found');
      const fetch = checkingFetch({ N: { format: 'plain' }, Taken: { options: [] } });
      const call = async (method: string, path: string, body?: unknown, subj = 'prename-alice') => {
        const res = await fetch(url + path, {
          method,
          headers: { authorization: 'Bearer stub:' + subj, 'content-type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const text = await res.text();
        const json: unknown = text === '' ? undefined : JSON.parse(text);
        return { status: res.status, text, json };
      };
      const codeOf = (r: { json: unknown }) =>
        (r.json as { error?: { code?: string } }).error?.code ?? '';
      const srcP = (ds: string) => '/v1/workspaces/' + ws + '/data-sources/' + ds;
      const rename = (ds: string, from: string, body: unknown, subj?: string) =>
        call('PATCH', srcP(ds) + '/properties/' + encodeURIComponent(from), body, subj);
      const made = async (path: string, body: unknown): Promise<Record<string, unknown>> => {
        const r = await call('POST', path, body);
        assert.equal(r.status, 201, r.text);
        return r.json as Record<string, unknown>;
      };

      const seed = async (title: string) => {
        const properties = [
          p('T', 'title'),
          p(RENAME_START, 'text'),
          p('N', 'number'),
          p('Taken', 'select'),
        ];
        const ds = String((await made(dbP(ws), { title, properties }))['dataSourceId']);
        const rows: string[] = [];
        for (const values of [
          { T: 'one', [RENAME_START]: 'b', N: 1 },
          { T: 'two', [RENAME_START]: 'a', N: 2 },
          { T: 'three', N: 3 },
        ])
          rows.push(String((await made(rp(ws, ds), { values }))['id']));
        const views: string[] = [];
        for (const [name, prop] of [
          ['Uses it', RENAME_START],
          ['Uses it last', RENAME_START],
          ['Does not', 'T'],
        ])
          views.push(
            String(
              (
                await made(srcP(ds) + '/views', {
                  name,
                  config: {
                    filters: [
                      { prop: 'N', op: 'gt', value: '0' },
                      { prop, op: 'is_not_empty' },
                      { prop, op: 'neq', value: RENAME_START },
                    ],
                    sorts: [
                      { prop, order: 'asc' },
                      { prop: 'N', order: 'desc' },
                    ],
                  },
                })
              )['id'],
            ),
          );
        return { ds, rows, views };
      };
      const one = await seed('Rename 1');
      const two = await seed('Rename 2');
      const three = await seed('Rename 3');
      const { ds } = one;
      // Numbers that JavaScript cannot hold must survive the rewrite of the row.
      await adminPool.query(
        `UPDATE rows SET values = values || '{"N": 123456789012345678901234567890.5}' WHERE id = $1`,
        [one.rows[2]],
      );

      type State = Record<
        'properties' | 'rows' | 'views' | 'pages',
        Array<Record<string, unknown>>
      >;
      const stateOf = async (source: string): Promise<State> => {
        const read = async (sql: string) =>
          (await adminPool.query<Record<string, unknown>>(sql, [ws, source])).rows;
        const own = ' WHERE workspace_id = $1 AND data_source_id = $2 ORDER BY id';
        return {
          properties: await read(
            'SELECT id, name, type, position, config, updated_at FROM properties' + own,
          ),
          rows: await read('SELECT id, page_id, values::text AS json, updated_at FROM rows' + own),
          views: await read(
            'SELECT id, name, position, config::text AS json, updated_at FROM views' + own,
          ),
          pages: await read(
            'SELECT id, title, updated_at FROM pages WHERE workspace_id = $1 AND id IN (SELECT page_id FROM rows WHERE data_source_id = $2) ORDER BY id',
          ),
        };
      };
      /** Undoes the rename in the text of the state, so everything else can be compared as it is. */
      const withName = (state: State, from: string, name: string) => {
        const [a, b] = [JSON.stringify(from), JSON.stringify(name)];
        const plain = ({ updated_at, json, ...rest }: Record<string, unknown>) => {
          assert.ok(updated_at instanceof Date);
          if (typeof json !== 'string') return rest;
          const text = json.replaceAll(a + ':', b + ':').replaceAll('"prop": ' + a, '"prop": ' + b);
          // `jsonb` orders keys by length, so compare the numbers as text and the rest parsed.
          return { ...rest, json: JSON.parse(text) as unknown, digits: text.match(/[0-9.]{20,}/) };
        };
        return {
          properties: state.properties.map((r) => plain(r.name === from ? { ...r, name } : r)),
          rows: state.rows.map(plain),
          views: state.views.map(plain),
          pages: state.pages,
        };
      };

      // The same cases as the in-memory store, each one against the complete stored state.
      const otherBefore = await stateOf(two.ds);
      let current = RENAME_START;
      for (const { from, body, status, result } of RENAME_CASES) {
        const label = JSON.stringify([from, body]);
        const before = await stateOf(ds);
        const r = await rename(ds, from, body);
        assert.equal(r.status, status, label + r.text);
        const after = await stateOf(ds);
        if (status !== 200) assert.equal(codeOf(r), result, label);
        else assert.deepEqual(r.json, { name: result, type: 'text', position: 1 }, label);
        if (status !== 200 || result === current) {
          assert.deepEqual(after, before, label + ' must not write');
          continue;
        }
        assert.deepEqual(withName(after, result, result), withName(before, current, result), label);
        const texts = [...after.rows, ...after.views].map((x) => String(x['json'])).join();
        assert.ok(!texts.includes(JSON.stringify(current) + ':'), label);
        assert.ok(!texts.includes('"prop": ' + JSON.stringify(current)), label);
        current = result;
      }
      assert.ok(
        (await stateOf(ds)).rows.some((r) =>
          String(r['json']).includes('123456789012345678901234567890.5'),
        ),
      );
      const listed = await call('GET', srcP(ds) + '/views/' + one.views[0] + '/rows');
      assert.deepEqual(
        rowsOf(listed.json).map((r) => r.values),
        [
          { T: 'two', N: 2, [current]: 'a' },
          { T: 'one', N: 1, [current]: 'b' },
        ],
      );

      // The title column is renamed like any other, and the pages of its rows keep their titles.
      const titled = await stateOf(ds);
      assert.deepEqual(titled.pages.map((page) => page['title']).sort(), ['one', 'three', 'two']);
      const heading = await rename(ds, 'T', { name: 'Heading' });
      assert.deepEqual(heading.json, { name: 'Heading', type: 'title', position: 0 }, heading.text);
      const retitled = await stateOf(ds);
      assert.deepEqual(retitled.pages, titled.pages);
      assert.deepEqual(withName(retitled, 'Heading', 'Heading'), withName(titled, 'T', 'Heading'));
      assert.ok(retitled.rows.every((r) => String(r['json']).includes('"Heading": ')));
      assert.equal((await rename(ds, 'Heading', { name: 'T' })).status, 200);
      assert.deepEqual((await stateOf(ds)).pages, titled.pages);

      const settled = await stateOf(ds);
      const stranger = await rename(ds, current, { name: 'New' }, 'prename-bob');
      assert.deepEqual([stranger.status, codeOf(stranger)], [404, 'workspace_not_found']);
      assert.deepEqual(await stateOf(ds), settled);

      // The views are written last, so a failure there must undo the column and the rows.
      await adminPool.query(
        "CREATE FUNCTION fail_view() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$",
      );
      await adminPool.query(
        'CREATE TRIGGER fail_view BEFORE UPDATE ON views FOR EACH ROW EXECUTE FUNCTION fail_view()',
      );
      const failed = await rename(ds, current, { name: 'New' });
      assert.deepEqual([failed.status, codeOf(failed)], [500, 'internal_error']);
      await adminPool.query('DROP TRIGGER fail_view ON views');
      assert.deepEqual(await stateOf(ds), settled);

      const waitFor = async (count: number, label: string) => {
        const waiting =
          "SELECT count(*)::int AS c FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'";
        let blocked = 0;
        for (let i = 0; i < 200 && blocked !== count; i += 1) {
          await new Promise((r) => setTimeout(r, 25));
          blocked = await countSql(maint, waiting, [testDb]);
        }
        assert.equal(blocked, count, label);
      };
      /** Holds one stored record, so the request that has to write it stops in the middle. */
      const holding = async <T>(
        table: 'rows' | 'views',
        id: string | undefined,
        run: () => Promise<T>,
      ) => {
        const holder = await adminPool.connect();
        try {
          await holder.query('BEGIN');
          await holder.query('SELECT id FROM ' + table + ' WHERE id = $1 FOR UPDATE', [id]);
          return await run();
        } finally {
          await holder.query('COMMIT');
          holder.release();
        }
      };
      const rowP = (index: number) => rp(ws, ds) + '/' + one.rows[index];
      const statuses = async (requests: ReadonlyArray<ReturnType<typeof call>>) =>
        (await Promise.all(requests)).map((r) => [r.status, r.status < 300 ? '' : codeOf(r)]);

      // A rename that runs: every writer waits for it and then sees only the new name.
      const old = { values: { [current]: 'late' } };
      const oldSort = { filters: [], sorts: [{ prop: current, order: 'asc' }] };
      const fresh = { values: { T: 'fresh' } };
      const during = await holding('views', one.views[1], async () => {
        const renaming = rename(ds, current, { name: 'Mid' });
        await waitFor(1, 'the rename must wait for the view');
        const elsewhere = [
          call('POST', rp(ws, three.ds), fresh),
          call('POST', srcP(three.ds) + '/bulk-rows', { items: [fresh] }),
        ];
        assert.deepEqual(await bounded(statuses(elsewhere), 'new rows of another data source'), [
          [201, ''],
          [201, ''],
        ]);
        const writers = [
          call('PATCH', rowP(0), old),
          call('POST', rp(ws, ds), old),
          call('POST', srcP(ds) + '/bulk-rows', { items: [old] }),
          call('POST', srcP(ds) + '/views', { name: 'Late', config: oldSort }),
          call('PUT', srcP(ds) + '/views/' + one.views[2], { name: 'Late', config: oldSort }),
          call('PATCH', rowP(1), { values: { T: 'edited' } }),
          call('POST', rp(ws, ds), fresh),
        ];
        await waitFor(1 + writers.length, 'every writer must wait for the rename');
        return { renaming, writers };
      });
      assert.equal((await during.renaming).status, 200);
      assert.deepEqual(await statuses(during.writers), [
        ...Array.from({ length: 5 }, () => [400, 'invalid_body']),
        [200, ''],
        [201, ''],
      ]);
      const edited = await call('GET', rowP(1));
      assert.deepEqual((edited.json as RowDto).values, { T: 'edited', N: 2, Mid: 'a' });

      // An edit that runs: the rename waits for it, other row writers do not.
      const before = await holding('rows', one.rows[0], async () => {
        const editing = call('PATCH', rowP(0), { values: { Mid: 'kept' } });
        await waitFor(1, 'the edit must wait for its row');
        const others = await statuses([
          call('PATCH', rowP(1), { values: { N: 5 } }),
          call('POST', rp(ws, ds), fresh),
          call('POST', srcP(ds) + '/bulk-rows', { items: [fresh] }),
        ]);
        assert.deepEqual(others, [
          [200, ''],
          [201, ''],
          [201, ''],
        ]);
        const renaming = rename(ds, 'Mid', { name: 'End' });
        await waitFor(2, 'the rename must wait for the edit');
        // The rename holds only the workspace now, which must not stop new rows.
        const added = [
          call('POST', rp(ws, ds), fresh),
          call('POST', srcP(ds) + '/bulk-rows', { items: [fresh] }),
        ];
        assert.deepEqual(await bounded(statuses(added), 'new rows next to a waiting rename'), [
          [201, ''],
          [201, ''],
        ]);
        return { editing, renaming };
      });
      assert.deepEqual(await statuses([before.editing, before.renaming]), [
        [200, ''],
        [200, ''],
      ]);
      const kept = await call('GET', rowP(0));
      assert.deepEqual((kept.json as RowDto).values, { T: 'one', N: 1, End: 'kept' });

      // All writers at once: no deadlock, no server error, and never a value under an old name.
      let name = 'End';
      for (let round = 0; round < 15; round += 1) {
        const next = 'Round ' + String(round);
        const values = { T: 'r', [name]: 'v' };
        const extra = await made(rp(ws, ds), fresh);
        const results = await Promise.all([
          call('POST', rp(ws, ds), { values }),
          call('PATCH', rowP(0), { values: { [name]: 'v' } }),
          rename(ds, name, { name: next }),
          call('PATCH', rowP(1), { values }),
          call('POST', srcP(ds) + '/bulk-rows', { items: [{ values }, { values }] }),
          call('DELETE', rp(ws, ds) + '/' + String(extra['id'])),
          call('PUT', srcP(ds) + '/properties-order', { names: ['T', name, 'N', 'Taken'] }),
          call('PUT', srcP(ds) + '/views/' + one.views[2], {
            name: 'Busy',
            config: { filters: [], sorts: [{ prop: name, order: 'asc' }] },
          }),
        ]);
        for (const r of results) assert.ok(r.status < 300 || codeOf(r) === 'invalid_body', r.text);
        assert.equal(results[2]?.status, 200, results[2]?.text);
        name = next;
        const stale = await adminPool.query(
          "SELECT key FROM rows, jsonb_object_keys(values) AS key WHERE data_source_id = $1 AND key NOT IN ('T', 'N', $2)",
          [ds, name],
        );
        assert.deepEqual(stale.rows, []);
        const views = await call('GET', srcP(ds) + '/views');
        const props = [...views.text.matchAll(/"prop": ?"([^"]*)"/g)].map((m) => m[1]);
        assert.deepEqual(
          props.filter((prop) => prop !== 'N' && prop !== 'T' && prop !== name),
          [],
        );
      }
      assert.deepEqual(await stateOf(two.ds), otherBefore);

      signals.emit('SIGTERM');
      assert.equal(await bounded(running), 0);
      done = undefined;
      assert.deepEqual(errs, []);
      assert.deepEqual(poolErrors, []);
    } finally {
      if (done !== undefined) {
        signals.emit('SIGTERM');
        await bounded(done);
      }
      await adminPool.end();
      await maint.query('DROP DATABASE IF EXISTS "' + testDb + '" WITH (FORCE)');
      await maint.end();
    }
  });

  test('database property delete over Postgres RLS', { timeout: 120_000 }, async () => {
    const adminBase = process.env['DATABASE_ADMIN_URL'] ?? '';
    const appBase = process.env['DATABASE_URL'] ?? '';
    assert.ok(adminBase !== '' && appBase !== '', 'DATABASE_URL and DATABASE_ADMIN_URL required');
    const testDb = 'notnote_api_pdelete_it_' + randomBytes(6).toString('hex');
    const maint = new Pool({ connectionString: adminBase, max: 1 });
    const adminPool = new Pool({ connectionString: withDb(adminBase, testDb), max: 4 });
    const poolErrors: Error[] = [];
    for (const pl of [maint, adminPool]) pl.on('error', (e: Error) => poolErrors.push(e));
    const signals = new EventEmitter();
    const out: string[] = [];
    const errs: string[] = [];
    let done: Promise<number> | undefined;
    const bounded = async <T>(running: Promise<T>): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('shutdown timed out')), 15_000);
      });
      try {
        return await Promise.race([running, late]);
      } finally {
        clearTimeout(timer);
      }
    };
    try {
      await maint.query('CREATE DATABASE "' + testDb + '" TEMPLATE template0');
      assert.deepEqual(await applyMigrations(adminPool), ['0001', '0002', '0003', '0004', '0005']);
      for (const subj of ['pdelete-alice', 'pdelete-bob'])
        await adminPool.query(
          'INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)',
          [resolveStubUserId(subj), 'stub:' + subj, subj],
        );
      const ws = randomUUID();
      await adminPool.query(WS_SQL, [ws, 'PdeleteWS', 'itpd-' + ws.slice(0, 8)]);
      await adminPool.query(MEM_SQL, [ws, resolveStubUserId('pdelete-alice')]);
      const running = runServer({
        env: {
          API_PORT: '0',
          DATABASE_URL: withDb(appBase, testDb),
          DATABASE_ADMIN_URL: withDb(adminBase, testDb),
        },
        signals,
        stdout: { write: (s: string) => void out.push(s) },
        stderr: { write: (s: string) => void errs.push(s) },
        stopLimitMs: 2_000,
      });
      done = running;
      for (let i = 0; i < 200 && !out.join('').includes('Listening on'); i += 1)
        await new Promise((r) => setTimeout(r, 25));
      const url = /Listening on (http:\/\/[^\s]+)/.exec(out.join(''))?.[1] ?? '';
      assert.ok(url !== '', 'server listening URL not found');
      const call = async (method: string, path: string, body?: unknown, subj = 'pdelete-alice') => {
        const res = await fetch(url + path, {
          method,
          headers: { authorization: 'Bearer stub:' + subj, 'content-type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const text = await res.text();
        const json: unknown = text === '' ? undefined : JSON.parse(text);
        return { status: res.status, text, json };
      };
      const codeOf = (r: { json: unknown }) =>
        (r.json as { error?: { code?: string } } | undefined)?.error?.code ?? '';
      const answer = async (request: ReturnType<typeof call>) => {
        const r = await request;
        return [r.status, codeOf(r)];
      };
      const srcP = (ds: string) => '/v1/workspaces/' + ws + '/data-sources/' + ds;
      const remove = (ds: string, name: string, subj?: string) =>
        call('DELETE', srcP(ds) + '/properties/' + encodeURIComponent(name), undefined, subj);
      const made = async (path: string, body: unknown, key = 'id'): Promise<string> => {
        const r = await call('POST', path, body);
        assert.equal(r.status, 201, r.text);
        return String((r.json as Record<string, unknown>)[key]);
      };
      const seed = async (title: string) => {
        const ds = await made(dbP(ws), { title, properties: DELETE_PROPS }, 'dataSourceId');
        const rows: string[] = [];
        for (const values of DELETE_ROWS) rows.push(await made(rp(ws, ds), { values }));
        const views: string[] = [];
        for (const view of DELETE_VIEWS) views.push(await made(srcP(ds) + '/views', view));
        return { ds, rows, views };
      };
      const { ds, rows, views } = await seed('Delete 1');
      const { ds: other } = await seed('Delete 2');
      // Views of another data source that use the same names must not block a deletion here.
      const sortBy = (prop: string) => ({ filters: [], sorts: [{ prop, order: 'asc' }] });
      for (const name of ['a/b %2F', 'First', 'Last'])
        await made(srcP(other) + '/views', { name: 'Sort ' + name, config: sortBy(name) });
      const stateOf = async (source: string) => {
        const read = async (sql: string) =>
          (await adminPool.query<Record<string, unknown>>(sql, [ws, source])).rows;
        const own = ' WHERE workspace_id = $1 AND data_source_id = $2 ORDER BY ';
        return {
          properties: await read(
            'SELECT id, name, type, position, config, updated_at FROM properties' +
              own +
              'position',
          ),
          rows: await read(
            'SELECT id, page_id, values::text AS json, updated_at FROM rows' + own + 'id',
          ),
          views: await read(
            'SELECT id, name, position, config::text AS json, updated_at FROM views' + own + 'id',
          ),
          pages: await read(
            'SELECT id, title, updated_at FROM pages WHERE workspace_id = $1 AND id IN (SELECT page_id FROM rows WHERE data_source_id = $2) ORDER BY id',
          ),
        };
      };
      type State = Awaited<ReturnType<typeof stateOf>>;
      /** The state without `name`, computed by Postgres for the values so that all digits are kept. */
      const without = async (state: State, name: string) => {
        const left = state.properties.filter((prop) => prop['name'] !== name);
        const stripped = [];
        for (const { id, page_id, json } of state.rows) {
          const res = await adminPool.query<{ json: string }>(
            'SELECT ($1::jsonb - $2::text)::text AS json',
            [json, name],
          );
          stripped.push({ id, page_id, json: res.rows[0]?.json });
        }
        return {
          properties: left.map(({ id, type, name: n }, position) => ({
            id,
            type,
            name: n,
            position,
          })),
          rows: stripped,
          views: state.views,
          pages: state.pages,
        };
      };
      const comparable = (state: State) => ({
        properties: state.properties.map(({ id, type, name, position }) => ({
          id,
          type,
          name,
          position,
        })),
        rows: state.rows.map(({ id, page_id, json }) => ({ id, page_id, json })),
        views: state.views,
        pages: state.pages,
      });

      const start = await stateOf(ds);
      const otherBefore = await stateOf(other);
      assert.deepEqual(await answer(remove(ds, 'First', 'pdelete-bob')), [
        404,
        'workspace_not_found',
      ]);
      assert.deepEqual(await stateOf(ds), start);

      // The positions are written last, so a failure there must undo the column and the rows.
      await adminPool.query(
        "CREATE FUNCTION fail_position() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$",
      );
      await adminPool.query(
        'CREATE TRIGGER fail_position BEFORE UPDATE ON properties FOR EACH ROW EXECUTE FUNCTION fail_position()',
      );
      assert.deepEqual(await answer(remove(ds, 'First')), [500, 'internal_error']);
      await adminPool.query('DROP TRIGGER fail_position ON properties');
      assert.deepEqual(await stateOf(ds), start);

      // The same cases as the in-memory store, each one against the complete stored state.
      for (const { name, status, result } of DELETE_CASES) {
        const before = await stateOf(ds);
        const r = await remove(ds, name);
        assert.equal(r.status, status, name + r.text);
        const after = await stateOf(ds);
        if (typeof result === 'string') {
          assert.equal(codeOf(r), result, name);
          assert.deepEqual(after, before, name + ' must not write');
          continue;
        }
        assert.equal(r.text, '', name);
        assert.deepEqual(
          after.properties.map((prop) => prop['name']),
          result,
        );
        assert.deepEqual(comparable(after), await without(before, name), name);
      }
      assert.deepEqual(await stateOf(other), otherBefore);

      // Numbers that JavaScript cannot hold must survive the rewrite of the row.
      const digits = '123456789012345678901234567890.5';
      const otherView = (await stateOf(other)).views.find((view) => view['name'] === 'Sort First');
      assert.equal(
        (await call('DELETE', srcP(other) + '/views/' + String(otherView?.['id']))).status,
        204,
      );
      await adminPool.query(
        `UPDATE rows SET values = values || '{"a/b %2F": ${digits}}' WHERE data_source_id = $1`,
        [other],
      );
      assert.equal((await remove(other, 'First')).status, 204);
      assert.ok((await stateOf(other)).rows.every((r) => String(r['json']).includes(digits)));

      // A new column with an old name starts empty, also with another type.
      const addColumn = (name: string, type: string) =>
        made(srcP(ds) + '/properties', { name, type });
      const holders = async (name: string) =>
        countSql(adminPool, CNT + 'rows WHERE data_source_id = $1 AND values ? $2', [ds, name]);
      for (const type of ['number', 'text']) {
        await addColumn('First', type);
        assert.equal(await holders('First'), 0, type);
        const value = type === 'number' ? 7 : 'seven';
        const edit = await call('PATCH', rp(ws, ds) + '/' + rows[0], { values: { First: value } });
        assert.equal(edit.status, 200, edit.text);
        assert.equal((await remove(ds, 'First')).status, 204);
      }

      const waitFor = async (count: number, label: string) => {
        const waiting =
          "SELECT count(*)::int AS c FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'";
        let blocked = 0;
        for (let i = 0; i < 200 && blocked !== count; i += 1) {
          await new Promise((r) => setTimeout(r, 25));
          blocked = await countSql(maint, waiting, [testDb]);
        }
        assert.equal(blocked, count, label);
      };
      /** Holds one stored record, so the request that has to lock it stops in the middle. */
      const holding = async <T>(
        table: 'rows' | 'data_sources',
        id: string | undefined,
        run: () => Promise<T>,
      ) => {
        const holder = await adminPool.connect();
        try {
          await holder.query('BEGIN');
          await holder.query('SELECT id FROM ' + table + ' WHERE id = $1 FOR UPDATE', [id]);
          return await run();
        } finally {
          await holder.query('COMMIT');
          holder.release();
        }
      };
      const rowP = (index: number) => rp(ws, ds) + '/' + rows[index];
      const late = { values: { Busy: 'late' } };
      const lateView = { name: 'Late', config: sortBy('Busy') };

      // A deletion that runs: every writer waits for it and then no longer knows the column.
      await addColumn('Busy', 'text');
      assert.equal((await call('PATCH', rowP(0), late)).status, 200);
      const during = await holding('rows', rows[0], async () => {
        const deleting = remove(ds, 'Busy');
        await waitFor(1, 'the deletion must wait for the row');
        const writers = [
          call('POST', srcP(ds) + '/views', lateView),
          call('PUT', srcP(ds) + '/views/' + views[1], lateView),
          call('PATCH', rowP(1), late),
          call('POST', rp(ws, ds), late),
          call('POST', srcP(ds) + '/bulk-rows', { items: [late] }),
          call('PATCH', rowP(0), { values: { T: 'edited' } }),
        ];
        await waitFor(1 + writers.length, 'every writer must wait for the deletion');
        return { deleting, writers };
      });
      assert.deepEqual(await answer(during.deleting), [204, '']);
      assert.deepEqual(await Promise.all(during.writers.map(answer)), [
        ...Array.from({ length: 5 }, () => [400, 'invalid_body']),
        [200, ''],
      ]);
      assert.equal(await holders('Busy'), 0);

      // An edit that runs: the deletion waits for it and then deletes its value too.
      await addColumn('Busy', 'text');
      const edited = await holding('rows', rows[0], async () => {
        const editing = call('PATCH', rowP(0), late);
        await waitFor(1, 'the edit must wait for its row');
        const deleting = remove(ds, 'Busy');
        await waitFor(2, 'the deletion must wait for the edit');
        return [editing, deleting];
      });
      assert.deepEqual(await Promise.all(edited.map(answer)), [
        [200, ''],
        [204, ''],
      ]);
      assert.equal(await holders('Busy'), 0);

      // A view that is created while the deletion waits for it prevents the deletion.
      await addColumn('Busy', 'text');
      const saved = await holding('data_sources', ds, async () => {
        const creating = call('POST', srcP(ds) + '/views', lateView);
        await waitFor(1, 'the new view must wait for its data source');
        const deleting = remove(ds, 'Busy');
        await waitFor(2, 'the deletion must wait for the new view');
        return [creating, deleting];
      });
      assert.deepEqual(await Promise.all(saved.map(answer)), [
        [201, ''],
        [409, 'property_in_use'],
      ]);
      const lateId = (await stateOf(ds)).views.find((view) => view['name'] === 'Late')?.['id'];
      assert.equal((await call('DELETE', srcP(ds) + '/views/' + String(lateId))).status, 204);

      // All writers at once: no deadlock, no server error, and never a value or view left behind.
      for (let round = 0; round < 15; round += 1) {
        const [view, deleted, ...writes] = await Promise.all([
          call('POST', srcP(ds) + '/views', lateView),
          remove(ds, 'Busy'),
          call('POST', rp(ws, ds), late),
          call('PATCH', rowP(0), late),
          call('POST', srcP(ds) + '/bulk-rows', { items: [late, late] }),
          call('PUT', srcP(ds) + '/properties-order', {
            names: ['Busy', 'T', 'Filtered', 'Sorted'],
          }),
        ]);
        for (const r of writes) assert.ok(r.status < 300 || codeOf(r) === 'invalid_body', r.text);
        if (view.status === 201) {
          assert.deepEqual([deleted.status, codeOf(deleted)], [409, 'property_in_use']);
          const id = (view.json as { id: string }).id;
          assert.equal((await call('DELETE', srcP(ds) + '/views/' + id)).status, 204);
          assert.equal((await remove(ds, 'Busy')).status, 204);
        } else {
          assert.deepEqual([view.status, codeOf(view)], [400, 'invalid_body']);
          assert.equal(deleted.status, 204, deleted.text);
        }
        assert.equal(await holders('Busy'), 0);
        const { properties, views: left } = await stateOf(ds);
        assert.deepEqual(
          properties.map((prop) => prop['position']),
          [0, 1, 2],
        );
        assert.ok(left.every((item) => !String(item['json']).includes('Busy')));
        await addColumn('Busy', 'text');
      }

      signals.emit('SIGTERM');
      assert.equal(await bounded(running), 0);
      done = undefined;
      assert.deepEqual(errs, []);
      assert.deepEqual(poolErrors, []);
    } finally {
      if (done !== undefined) {
        signals.emit('SIGTERM');
        await bounded(done);
      }
      await adminPool.end();
      await maint.query('DROP DATABASE IF EXISTS "' + testDb + '" WITH (FORCE)');
      await maint.end();
    }
  });

  test(
    'database CSV export works on Postgres RLS and in-memory stores',
    { timeout: 180_000 },
    async (t) => {
      const adminBase = process.env['DATABASE_ADMIN_URL'] ?? '';
      const appBase = process.env['DATABASE_URL'] ?? '';
      assert.ok(adminBase !== '' && appBase !== '', 'DATABASE_URL and DATABASE_ADMIN_URL required');
      const testDb = 'notnote_csv_it_' + randomBytes(6).toString('hex');
      const maint = new Pool({ connectionString: adminBase, max: 1 });
      const adminPool = new Pool({ connectionString: withDb(adminBase, testDb), max: 4 });
      const poolErrors: Error[] = [];
      for (const pool of [maint, adminPool])
        pool.on('error', (error: Error) => poolErrors.push(error));
      const pgSignals = new EventEmitter();
      const memSignals = new EventEmitter();
      const rlsQueries: string[] = [];
      const running: { sig: EventEmitter; done: Promise<number>; errs: string[] }[] = [];
      let createdDb = false;

      type CsvReply = {
        status: number;
        headers: Headers;
        bytes: Uint8Array;
        text: string;
        json: unknown;
      };
      type Seed = {
        wsA: string;
        wsB: string;
        dbId: string;
        dsA: string;
        dsB: string;
        srcA: string;
        srcB: string;
      };

      const request = async (
        base: string,
        user: string,
        method: string,
        path: string,
        body?: unknown,
      ): Promise<CsvReply> => {
        const headers: Record<string, string> = { authorization: 'Bearer stub:csv-' + user };
        if (body !== undefined) headers['content-type'] = 'application/json';
        const res = await fetch(base + path, {
          method,
          headers,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const bytes = new Uint8Array(await res.arrayBuffer());
        const text = new TextDecoder().decode(bytes);
        const json =
          text !== '' && (res.headers.get('content-type') ?? '').includes('application/json')
            ? JSON.parse(text)
            : undefined;
        return { status: res.status, headers: res.headers, bytes, text, json };
      };

      const parseCsv = (text: string): string[][] => {
        const out: string[][] = [];
        let row: string[] = [];
        let field = '';
        let quoted = false;
        let i = 0;
        while (i < text.length) {
          const ch = text.charAt(i);
          if (quoted) {
            if (ch === '"') {
              if (text.charAt(i + 1) === '"') {
                field += '"';
                i += 2;
                continue;
              }
              quoted = false;
              i += 1;
              continue;
            }
            field += ch;
            i += 1;
            continue;
          }
          if (ch === '"' && field === '') {
            quoted = true;
            i += 1;
            continue;
          }
          if (ch === ',') {
            row.push(field);
            field = '';
            i += 1;
            continue;
          }
          if (ch === '\r' && text.charAt(i + 1) === '\n') {
            row.push(field);
            out.push(row);
            row = [];
            field = '';
            i += 2;
            continue;
          }
          if (ch === '\n' || ch === '\r') throw new Error('Bare line break outside quotes');
          field += ch;
          i += 1;
        }
        if (quoted || row.length !== 0 || field !== '') throw new Error('Missing final CRLF');
        return out;
      };

      const csvNames = (text: string): string[] => {
        const rows = parseCsv(text);
        const at = (rows[0] ?? []).indexOf('Name');
        assert.ok(at >= 0);
        return rows.slice(1).map((row) => row[at] ?? '');
      };
      const csvNamesFromJson = (json: unknown): string[] =>
        (json as { rows: { values: Record<string, unknown> }[] }).rows.map((row) =>
          typeof row.values['Name'] === 'string' ? row.values['Name'] : '',
        );

      const waitUrl = async (out: string[]): Promise<string> => {
        for (let i = 0; i < 200 && !out.join('').includes('Listening on'); i += 1)
          await new Promise((r) => setTimeout(r, 25));
        const url = /Listening on (http:\/\/[^\s]+)/.exec(out.join(''))?.[1] ?? '';
        assert.ok(url !== '', 'server listening URL not found');
        return url;
      };

      const seedServer = async (base: string): Promise<Seed> => {
        const suffix = randomBytes(4).toString('hex');
        const makeWs = async (user: string, label: string) => {
          const r = await request(base, user, 'POST', '/v1/workspaces', {
            name: label,
            slug: label.toLowerCase().replaceAll(' ', '-') + '-' + suffix,
          });
          assert.equal(r.status, 201, r.text);
          return (r.json as { id: string }).id;
        };
        const wsA = await makeWs('alice', 'CSV WS A');
        const wsB = await makeWs('bob', 'CSV WS B');
        const bobId = resolveStubUserId('csv-bob');
        const addedMember = await request(base, 'alice', 'POST', `/v1/workspaces/${wsA}/members`, {
          userId: bobId,
        });
        assert.ok(addedMember.status === 201 || addedMember.status === 200, addedMember.text);

        const db = await request(base, 'alice', 'POST', `/v1/workspaces/${wsA}/databases`, {
          title: 'Café "Timur"/\nData',
          properties: [
            { name: 'Notes', type: 'text' },
            { name: 'Name', type: 'title' },
            { name: 'Qty', type: 'number' },
            { name: 'Done', type: 'checkbox' },
            { name: 'Tag', type: 'select' },
            { name: 'Tags', type: 'multi_select' },
            { name: 'Stage', type: 'status' },
            { name: 'Due', type: 'date' },
            { name: 'Link', type: 'url' },
            { name: 'Mail', type: 'email' },
            { name: 'Tel', type: 'phone' },
          ],
        });
        assert.equal(db.status, 201, db.text);
        const { id: dbId, dataSourceId: dsA } = db.json as { id: string; dataSourceId: string };
        const srcA = `/v1/workspaces/${wsA}/data-sources/${dsA}`;
        const rows = [
          {
            Name: 'Alpha',
            Notes: 'say "hi",\r\nline',
            Qty: 10,
            Done: true,
            Tag: '=Urgent',
            Tags: ['red', 'blue'],
            Stage: 'Doing',
            Due: '2026-03-01',
            Link: 'https://example.com/a',
            Mail: 'a@example.com',
            Tel: '+62 812 3456 7890',
          },
          {
            Name: 'Beta',
            Notes: '=SUM(A1)',
            Qty: 2,
            Done: false,
            Tag: 'Normal',
            Tags: ['x'],
            Stage: 'Todo',
            Due: '2026-03-02',
            Link: 'https://example.com/b',
            Mail: 'b@example.com',
            Tel: '08123456789',
          },
          {
            Name: 'Gamma',
            Qty: -5,
            Done: true,
            Tag: '@Tag',
            Tags: [],
            Stage: 'Doing',
            Link: 'https://example.com/c',
            Mail: 'c@example.com',
            Tel: '08123456780',
          },
          {
            Name: 'Delta',
            Qty: 0.1,
            Done: false,
            Tag: '-dash',
            Tags: ['=x'],
            Stage: 'Done',
            Due: '2026-03-04',
            Link: 'https://example.com/d',
            Mail: 'd@example.com',
            Tel: '08123456781',
          },
        ];
        for (const values of rows) {
          const added = await request(base, 'alice', 'POST', srcA + '/rows', { values });
          assert.equal(added.status, 201, added.text);
        }
        const dbB = await request(base, 'bob', 'POST', `/v1/workspaces/${wsB}/databases`, {
          title: 'Other Tenant Table',
          properties: [{ name: 'Name', type: 'title' }],
        });
        assert.equal(dbB.status, 201, dbB.text);
        const dsB = (dbB.json as { dataSourceId: string }).dataSourceId;
        const srcB = `/v1/workspaces/${wsB}/data-sources/${dsB}`;
        const rowB = await request(base, 'bob', 'POST', srcB + '/rows', {
          values: { Name: 'Bob Row' },
        });
        assert.equal(rowB.status, 201, rowB.text);
        return { wsA, wsB, dbId, dsA, dsB, srcA, srcB };
      };

      const verifyContract = async (base: string, seed: Seed): Promise<string> => {
        const csvPath = seed.srcA + '/rows.csv';
        const query = 'sortProp=Name&order=asc';
        const first = await request(base, 'alice', 'GET', `${csvPath}?${query}`);
        assert.equal(first.status, 200, first.text);
        assert.equal(first.headers.get('content-type'), 'text/csv; charset=utf-8');
        assert.equal(first.headers.get('x-truncated'), 'false');
        const cd = first.headers.get('content-disposition') ?? '';
        assert.ok(cd.startsWith('attachment; filename="'));
        assert.match(cd, /^[\x20-\x7e]+$/);
        const encodedName = cd.split(`filename*=UTF-8''`)[1] ?? '';
        assert.equal(decodeURIComponent(encodedName), 'Café TimurData.csv');
        const repeat = await request(base, 'alice', 'GET', `${csvPath}?${query}`);
        assert.equal(Buffer.compare(Buffer.from(first.bytes), Buffer.from(repeat.bytes)), 0);

        const records = parseCsv(first.text);
        const header = records[0] ?? [];
        assert.deepEqual(header, [
          'Name',
          'Notes',
          'Qty',
          'Done',
          'Tag',
          'Tags',
          'Stage',
          'Due',
          'Link',
          'Mail',
          'Tel',
        ]);
        assert.deepEqual(csvNames(first.text), ['Alpha', 'Beta', 'Delta', 'Gamma']);
        assert.equal(records.length, 5);
        const byName = new Map(records.slice(1).map((row) => [row[0] ?? '', row]));
        const alpha = byName.get('Alpha') ?? [];
        const beta = byName.get('Beta') ?? [];
        const gamma = byName.get('Gamma') ?? [];
        assert.equal(alpha[1], 'say "hi",\r\nline');
        assert.equal(alpha[3], 'TRUE');
        assert.equal(alpha[4], "'=Urgent");
        assert.equal(alpha[5], 'red, blue');
        assert.equal(alpha[10], "'+62 812 3456 7890");
        assert.equal(beta[1], "'=SUM(A1)");
        assert.equal(beta[3], 'FALSE');
        assert.equal(gamma[2], '-5');
        assert.equal(gamma[1], '');

        const unescaped = await request(base, 'alice', 'GET', `${csvPath}?${query}&escape=none`);
        const unescapedByName = new Map(
          parseCsv(unescaped.text)
            .slice(1)
            .map((row) => [row[0] ?? '', row]),
        );
        assert.equal((unescapedByName.get('Beta') ?? [])[1], '=SUM(A1)');
        assert.equal((unescapedByName.get('Alpha') ?? [])[4], '=Urgent');

        for (const qs of [
          'filterProp=Qty&op=gte&value=2&sortProp=Qty&order=desc',
          'filterProp=Stage&op=eq&value=Doing&sortProp=Name&order=desc',
          'filterProp=Done&op=eq&value=false&sortProp=Name&order=asc',
          'sortProp=Qty&order=desc',
        ]) {
          const listed = await request(base, 'alice', 'GET', `${seed.srcA}/rows?${qs}`);
          const exported = await request(base, 'alice', 'GET', `${csvPath}?${qs}`);
          assert.equal(exported.status, 200);
          const listNames = (
            listed.json as { rows: { values: Record<string, unknown> }[] }
          ).rows.map((row) => row.values['Name']);
          assert.deepEqual(csvNames(exported.text), listNames, qs);
        }

        for (const qs of [
          'filterProp=Qty&op=contains&value=1',
          'sortProp=Tags',
          'filterProp=Qty&op=eq&value=abc',
          'order=sideways',
          'filterProp=Name',
        ]) {
          const listed = await request(base, 'alice', 'GET', `${seed.srcA}/rows?${qs}`);
          const exported = await request(base, 'alice', 'GET', `${csvPath}?${qs}`);
          assert.equal(exported.status, 400);
          assert.equal(exported.status, listed.status);
          assert.equal(exported.text, listed.text);
          assert.equal(exported.headers.get('content-disposition'), null);
          assert.equal(exported.headers.get('x-truncated'), null);
        }

        const pages: [string, number, string][] = [
          ['limit=2', 2, 'true'],
          ['limit=2&offset=2', 2, 'false'],
          ['limit=2&offset=4', 0, 'false'],
          ['offset=3', 1, 'false'],
          ['limit=50000', 4, 'false'],
        ];
        const sortedNames = ['Alpha', 'Beta', 'Delta', 'Gamma'];
        for (const [suffix, count, truncated] of pages) {
          const page = await request(
            base,
            'alice',
            'GET',
            `${csvPath}?sortProp=Name&order=asc&${suffix}`,
          );
          assert.equal(page.status, 200);
          assert.equal(page.headers.get('x-truncated'), truncated);
          const params = new URLSearchParams(suffix);
          const start = Number(params.get('offset') ?? '0');
          assert.deepEqual(csvNames(page.text), sortedNames.slice(start, start + count));
        }
        for (const bad of ['limit=0', 'limit=50001', 'limit=1.5', 'offset=-1', 'offset=1000001']) {
          const badPage = await request(base, 'alice', 'GET', `${csvPath}?${bad}`);
          assert.equal(badPage.status, 400);
          assert.equal((badPage.json as { error: { code: string } }).error.code, 'invalid_query');
        }

        const list = await request(base, 'alice', 'GET', seed.srcA + '/rows');
        assert.equal(list.status, 200);
        assert.match(list.headers.get('content-type') ?? '', /application\/json/);
        const rowId = (list.json as { rows: { id: string }[] }).rows[0]?.id ?? '';
        const item = await request(base, 'alice', 'GET', `${seed.srcA}/rows/${rowId}`);
        assert.equal(item.status, 200);
        assert.match(item.headers.get('content-type') ?? '', /application\/json/);
        const wrongMethod = await request(base, 'alice', 'POST', csvPath, {});
        assert.equal(wrongMethod.status, 405);
        assert.equal(wrongMethod.headers.get('allow'), 'GET');
        const queryRoute = await request(base, 'alice', 'POST', `${seed.srcA}/rows/query`, {});
        assert.equal(queryRoute.status, 200);
        return first.text;
      };

      try {
        await maint.query('CREATE DATABASE "' + testDb + '" TEMPLATE template0');
        createdDb = true;
        await applyMigrations(adminPool);
        const pgOut: string[] = [];
        const pgErrs: string[] = [];
        const pgEnv = {
          API_PORT: '0',
          DATABASE_URL: withDb(appBase, testDb),
          DATABASE_ADMIN_URL: withDb(adminBase, testDb),
        };
        const pgServerDone = runServer({
          env: pgEnv,
          signals: pgSignals,
          stdout: { write: (s: string) => void pgOut.push(s) },
          stderr: { write: (s: string) => void pgErrs.push(s) },
          stopLimitMs: 2_000,
          createPool: (config) => {
            const pool = new Pool(config);
            if (config.connectionString !== pgEnv.DATABASE_URL) return pool;
            return pool.on('connect', (client) => {
              client.query = new Proxy(client.query, {
                apply: (query, self, args: unknown[]) => {
                  rlsQueries.push(String(args[0]));
                  return Reflect.apply(query, self, args);
                },
              });
            });
          },
        });
        running.push({ sig: pgSignals, done: pgServerDone, errs: pgErrs });
        const pgUrl = await waitUrl(pgOut);

        const memOut: string[] = [];
        const memErrs: string[] = [];
        const memServerDone = runServer({
          env: { API_PORT: '0' },
          signals: memSignals,
          stdout: { write: (s: string) => void memOut.push(s) },
          stderr: { write: (s: string) => void memErrs.push(s) },
          stopLimitMs: 2_000,
        });
        running.push({ sig: memSignals, done: memServerDone, errs: memErrs });
        const memUrl = await waitUrl(memOut);

        const pgSeed = await seedServer(pgUrl);
        const memSeed = await seedServer(memUrl);

        await t.test('Postgres CSV HTTP contract', async () => {
          await verifyContract(pgUrl, pgSeed);
        });
        await t.test('in-memory CSV HTTP contract', async () => {
          await verifyContract(memUrl, memSeed);
        });
        await t.test(
          'Postgres and in-memory CSV bytes are identical for the same rows',
          async () => {
            const a = await request(
              pgUrl,
              'alice',
              'GET',
              pgSeed.srcA + '/rows.csv?sortProp=Name&order=asc',
            );
            const b = await request(
              memUrl,
              'alice',
              'GET',
              memSeed.srcA + '/rows.csv?sortProp=Name&order=asc',
            );
            assert.equal(Buffer.compare(Buffer.from(a.bytes), Buffer.from(b.bytes)), 0);
          },
        );

        await t.test(
          'access refusal matches list rows on both stores without title leaks',
          async () => {
            const bobId = resolveStubUserId('csv-bob');
            for (const [base, seed] of [
              [pgUrl, pgSeed],
              [memUrl, memSeed],
            ] as const) {
              const missingRoot = `/v1/workspaces/${seed.wsA}/data-sources/00000000-0000-4000-8000-000000000099`;
              const pairs: [string, string, string, number, string][] = [
                ['carol', seed.srcA + '/rows.csv', seed.srcA + '/rows', 404, 'workspace_not_found'],
                [
                  'alice',
                  missingRoot + '/rows.csv',
                  missingRoot + '/rows',
                  404,
                  'data_source_not_found',
                ],
                [
                  'alice',
                  `/v1/workspaces/${seed.wsA}/data-sources/${seed.dsB}/rows.csv`,
                  `/v1/workspaces/${seed.wsA}/data-sources/${seed.dsB}/rows`,
                  404,
                  'data_source_not_found',
                ],
                [
                  'alice',
                  `/v1/workspaces/${seed.wsB}/data-sources/${seed.dsA}/rows.csv`,
                  `/v1/workspaces/${seed.wsB}/data-sources/${seed.dsA}/rows`,
                  404,
                  'workspace_not_found',
                ],
              ];
              for (const [tokenUser, csvPath, listPath, status, code] of pairs) {
                const csv = await request(base, tokenUser, 'GET', csvPath);
                const list = await request(base, tokenUser, 'GET', listPath);
                assert.equal(csv.status, status, csvPath);
                assert.equal(csv.status, list.status, csvPath);
                assert.equal(csv.text, list.text, csvPath);
                assert.equal((csv.json as { error: { code: string } }).error.code, code);
                assert.equal(csv.headers.get('content-disposition'), null);
                assert.equal(csv.headers.get('x-truncated'), null);
              }

              const granted = await request(
                base,
                'alice',
                'PUT',
                `/v1/workspaces/${seed.wsA}/databases/${seed.dbId}/grants/${bobId}`,
                { level: 'none' },
              );
              assert.equal(granted.status, 200, granted.text);
              rlsQueries.length = 0;
              const denied = await request(
                base,
                'bob',
                'GET',
                seed.srcA + '/rows.csv?sortProp=Name&order=asc',
              );
              const listed = await request(
                base,
                'bob',
                'GET',
                seed.srcA + '/rows?sortProp=Name&order=asc',
              );
              assert.equal(denied.status, 404);
              assert.equal(denied.status, listed.status);
              assert.equal(denied.text, listed.text);
              assert.equal(denied.headers.get('content-disposition'), null);
              for (const value of denied.headers.values())
                assert.equal(value.includes('Timur'), false);
              assert.equal(
                rlsQueries.some((q) => q.includes('SELECT d.title FROM data_sources')),
                false,
                'title SQL must not run before access is allowed',
              );
              assert.equal(
                rlsQueries.some((q) =>
                  q.startsWith('SELECT r.id, r.page_id, r.values FROM rows r'),
                ),
                false,
                'row SQL must not run before access is allowed',
              );

              const readGrant = await request(
                base,
                'alice',
                'PUT',
                `/v1/workspaces/${seed.wsA}/databases/${seed.dbId}/grants/${bobId}`,
                { level: 'read' },
              );
              assert.equal(readGrant.status, 200);
              const allowed = await request(base, 'bob', 'GET', seed.srcA + '/rows.csv');
              assert.equal(allowed.status, 200);
              assert.equal(allowed.headers.get('x-truncated'), 'false');
            }
          },
        );

        await t.test(
          'Postgres row grants and trashed subtrees match row listing and restore',
          async () => {
            const bobId = resolveStubUserId('csv-bob');
            const listed = await request(
              pgUrl,
              'alice',
              'GET',
              pgSeed.srcA + '/rows?sortProp=Name&order=asc',
            );
            const rows = (
              listed.json as {
                rows: { id: string; pageId: string; values: Record<string, unknown> }[];
              }
            ).rows;
            const alphaRow = rows.find((row) => row.values['Name'] === 'Alpha');
            const gammaRow = rows.find((row) => row.values['Name'] === 'Gamma');
            assert.ok(alphaRow && gammaRow);

            const pageGrants = `/v1/workspaces/${pgSeed.wsA}/pages/${alphaRow.pageId}/grants/${bobId}`;
            const denyPage = await request(pgUrl, 'alice', 'PUT', pageGrants, { level: 'none' });
            assert.equal(denyPage.status, 200, denyPage.text);
            const bobCsv = await request(
              pgUrl,
              'bob',
              'GET',
              pgSeed.srcA + '/rows.csv?sortProp=Name&order=asc',
            );
            const bobList = await request(
              pgUrl,
              'bob',
              'GET',
              pgSeed.srcA + '/rows?sortProp=Name&order=asc',
            );
            assert.equal(bobCsv.status, 200);
            assert.deepEqual(csvNames(bobCsv.text), csvNamesFromJson(bobList.json));
            assert.equal(csvNames(bobCsv.text).includes('Alpha'), false);
            const clearPageGrant = await request(pgUrl, 'alice', 'DELETE', pageGrants);
            assert.equal(clearPageGrant.status, 204);

            const parent = await request(
              pgUrl,
              'alice',
              'POST',
              `/v1/workspaces/${pgSeed.wsA}/pages`,
              {
                title: 'CSV Parent',
              },
            );
            assert.equal(parent.status, 201, parent.text);
            const parentId = (parent.json as { id: string }).id;
            for (const row of [alphaRow, gammaRow]) {
              const moved = await request(pgUrl, 'alice', 'PATCH', `/v1/pages/${row.pageId}`, {
                parentId,
              });
              assert.equal(moved.status, 200, moved.text);
            }
            const trashed = await request(pgUrl, 'alice', 'POST', `/v1/pages/${parentId}/trash`);
            assert.equal(trashed.status, 204, trashed.text);
            const duringCsv = await request(
              pgUrl,
              'alice',
              'GET',
              pgSeed.srcA + '/rows.csv?sortProp=Name&order=asc',
            );
            const duringList = await request(
              pgUrl,
              'alice',
              'GET',
              pgSeed.srcA + '/rows?sortProp=Name&order=asc',
            );
            assert.equal(duringCsv.status, duringList.status);
            assert.equal(duringCsv.status, 200);
            assert.deepEqual(csvNames(duringCsv.text), csvNamesFromJson(duringList.json));
            assert.deepEqual(csvNames(duringCsv.text), ['Beta', 'Delta']);

            const restored = await request(pgUrl, 'alice', 'POST', `/v1/pages/${parentId}/restore`);
            assert.equal(restored.status, 200, restored.text);
            const afterCsv = await request(
              pgUrl,
              'alice',
              'GET',
              pgSeed.srcA + '/rows.csv?sortProp=Name&order=asc',
            );
            assert.deepEqual(csvNames(afterCsv.text), ['Alpha', 'Beta', 'Delta', 'Gamma']);
          },
        );

        await t.test(
          'Postgres exports beyond 200 rows with one row SELECT and pages past 200',
          async () => {
            const bigDb = await request(
              pgUrl,
              'alice',
              'POST',
              `/v1/workspaces/${pgSeed.wsA}/databases`,
              {
                title: 'Big CSV Table',
                properties: [
                  { name: 'Name', type: 'title' },
                  { name: 'N', type: 'number' },
                ],
              },
            );
            assert.equal(bigDb.status, 201);
            const bigDs = (bigDb.json as { dataSourceId: string }).dataSourceId;
            const bigSrc = `/v1/workspaces/${pgSeed.wsA}/data-sources/${bigDs}`;
            for (let start = 0; start < 205; start += 50) {
              const items = Array.from({ length: Math.min(50, 205 - start) }, (_, k) => ({
                values: { Name: `Row ${String(start + k).padStart(4, '0')}`, N: start + k },
              }));
              const added = await request(pgUrl, 'alice', 'POST', bigSrc + '/bulk-rows', { items });
              assert.equal(added.status, 201, added.text);
            }

            rlsQueries.length = 0;
            const capped = await request(pgUrl, 'alice', 'GET', bigSrc + '/rows.csv?limit=201');
            assert.equal(capped.status, 200);
            assert.equal(capped.headers.get('x-truncated'), 'true');
            assert.equal(parseCsv(capped.text).length, 202);
            const rowSelects = rlsQueries.filter((q) =>
              q.startsWith('SELECT r.id, r.page_id, r.values FROM rows r'),
            );
            assert.equal(rowSelects.length, 1, 'CSV export must issue one row SELECT');

            const defaults = await request(pgUrl, 'alice', 'GET', bigSrc + '/rows.csv');
            assert.equal(parseCsv(defaults.text).length, 206);
            assert.equal(defaults.headers.get('x-truncated'), 'false');
            const last = await request(
              pgUrl,
              'alice',
              'GET',
              bigSrc + '/rows.csv?limit=5&offset=204',
            );
            assert.equal(parseCsv(last.text).length, 2);
            assert.equal(last.headers.get('x-truncated'), 'false');
            const mid = await request(
              pgUrl,
              'alice',
              'GET',
              bigSrc + '/rows.csv?limit=5&offset=199',
            );
            assert.equal(parseCsv(mid.text).length, 6);
            assert.equal(mid.headers.get('x-truncated'), 'true');
            const end = await request(
              pgUrl,
              'alice',
              'GET',
              bigSrc + '/rows.csv?limit=5&offset=200',
            );
            assert.equal(parseCsv(end.text).length, 6);
            assert.equal(end.headers.get('x-truncated'), 'false');
          },
        );

        pgSignals.emit('SIGTERM');
        assert.equal(await pgServerDone, 0);
        memSignals.emit('SIGTERM');
        assert.equal(await memServerDone, 0);
        assert.deepEqual(pgErrs, []);
        assert.deepEqual(memErrs, []);
        assert.deepEqual(poolErrors, []);
      } finally {
        for (const entry of running) entry.sig.emit('SIGTERM');
        for (const entry of running) await entry.done.catch(() => undefined);
        await adminPool.end();
        if (createdDb) await maint.query('DROP DATABASE IF EXISTS "' + testDb + '" WITH (FORCE)');
        await maint.end();
      }
    },
  );
}
