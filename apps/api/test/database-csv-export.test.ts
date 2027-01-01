import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import {
  CSV_ABSENT_MARKER,
  buildCsvExport,
  csvContentDisposition,
  formatCsvValue,
  orderCsvProperties,
} from '../src/csv-export';
import { parseExportRowsQueryParams, parseListRowsQueryParams } from '../src/database-rows';
import type {
  DatabasePropertyDto,
  DatabasePropertyType,
  DatabaseRowsStore,
  ExportRowsQuery,
} from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import {
  DATA_SOURCE_ID_SQL,
  DATA_SOURCE_PROPERTIES_SQL,
  EXPORT_DATABASE_TITLE_SQL,
  LIST_DATA_SOURCE_PROPERTIES_SQL,
  createPostgresDatabaseRowsStore,
} from '../src/postgres-database-rows-store';
import { MEMBERSHIP_SQL } from '../src/postgres-store';
import { createApiServer } from '../src/server';

const ALICE = 'Bearer stub:alice';
const BOB = 'Bearer stub:bob';
const CAROL = 'Bearer stub:carol';
const ALICE_ID = resolveStubUserId('alice');
const BOB_ID = resolveStubUserId('bob');
const servers: Server[] = [];

type Reply = { status: number; headers: Headers; text: string; json: unknown };
type PropSeed = { name: string; type: DatabasePropertyType };

const PROPS: PropSeed[] = [
  { name: 'Notes', type: 'text' },
  { name: 'Qty', type: 'number' },
  { name: 'Name', type: 'title' },
  { name: 'Done', type: 'checkbox' },
  { name: 'Tag', type: 'select' },
  { name: 'Tags', type: 'multi_select' },
  { name: 'Stage', type: 'status' },
  { name: 'Due', type: 'date' },
  { name: 'Link', type: 'url' },
  { name: 'Mail', type: 'email' },
  { name: 'Tel', type: 'phone' },
];
const HEADER_NAMES = PROPS.map((p) => p.name);
const EXPECTED_HEADER = [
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
];
const TYPES_BY_NAME: Record<string, string> = Object.fromEntries(
  PROPS.map((p) => [p.name, p.type]),
);

const prop = (name: string, type: DatabasePropertyType, position: number): DatabasePropertyDto => ({
  name,
  type,
  position,
});

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  if (server.listening) await new Promise((resolve) => server.close(resolve));
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) await closeServer(server);
});

/** Strict RFC 4180 reader: records end in CRLF and quoted fields may contain CRLF/LF/quotes. */
function parseCsv(text: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let i = 0;
  while (i < text.length) {
    const ch = text.charAt(i);
    if (quoted) {
      if (ch !== '"') {
        field += ch;
        i += 1;
        continue;
      }
      if (text.charAt(i + 1) === '"') {
        field += '"';
        i += 2;
        continue;
      }
      quoted = false;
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
}

function failureOf(run: () => unknown): { code?: string; message?: string } {
  try {
    run();
  } catch (error) {
    if (typeof error === 'object' && error !== null) {
      const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined;
      const message =
        'message' in error && typeof error.message === 'string' ? error.message : undefined;
      return {
        ...(code === undefined ? {} : { code }),
        ...(message === undefined ? {} : { message }),
      };
    }
    return {};
  }
  throw new Error('Expected failure');
}

async function fetchReply(
  base: string,
  path: string,
  method = 'GET',
  token?: string,
  body?: unknown,
): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (token !== undefined) headers['authorization'] = token;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(base + path, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  const json =
    text !== '' && (res.headers.get('content-type') ?? '').includes('application/json')
      ? JSON.parse(text)
      : undefined;
  return { status: res.status, headers: res.headers, text, json };
}

async function serveInMemory(
  options: { rows?: number; title?: string; extra?: Partial<DatabaseRowsStore> } = {},
) {
  const ws = randomUUID();
  const store = createInMemoryDatabaseRowsStore({
    workspaces: [{ id: ws, memberIds: [ALICE_ID, BOB_ID] }],
  });
  const created = await store.createDatabase(ALICE_ID, ws, {
    title: options.title ?? 'Tasks',
    properties: PROPS,
  });
  const ds = created.dataSourceId;
  for (let i = 0; i < (options.rows ?? 5); i += 1) {
    const baseValues: Record<string, unknown> = {
      Name: ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon'][i] ?? `Row ${i}`,
      Notes: i === 0 ? 'say "hi",\r\nnext line' : i === 1 ? '=SUM(A1)' : 'plain',
      Qty: [10, 2, 5, 0, -5][i] ?? i,
      Done: i % 2 === 0,
      Tag: i === 1 ? '=Urgent' : 'Normal',
      Tags: i === 0 ? ['red', 'blue'] : ['x'],
      Stage: 'Doing',
      Due: '2026-03-01',
      Link: 'https://example.com/a?x=1',
      Mail: 'a@example.com',
      Tel: '+62 812 3456 7890',
    };
    await store.addRow(ALICE_ID, ws, ds, baseValues);
  }
  const databaseRowsStore: DatabaseRowsStore = { ...store, ...options.extra };
  const server = createApiServer({ databaseRowsStore });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('No TCP address');
  const base = `http://127.0.0.1:${address.port}`;
  const root = `/v1/workspaces/${ws}/data-sources/${ds}`;
  const get = (path: string, token?: string) => fetchReply(base, path, 'GET', token);
  return {
    store,
    databaseRowsStore,
    ws,
    ds,
    dbId: created.id,
    base,
    root,
    rowsPath: root + '/rows',
    csvPath: root + '/rows.csv',
    get,
  };
}

function callStoreExport(
  store: DatabaseRowsStore,
  userId: string,
  ws: string,
  ds: string,
  query: ExportRowsQuery,
) {
  const fn = store.exportRows;
  if (fn === undefined) return Promise.reject(new Error('exportRows missing'));
  return fn.call(store, userId, ws, ds, query);
}

describe('CSV formatting', () => {
  it('uses title first, position order, RFC 4180 CRLF, and exact typed values', () => {
    const properties = [
      prop('Notes', 'text', 2),
      prop('Qty', 'number', 1),
      prop('Name', 'title', 5),
      prop('Done', 'checkbox', 3),
      prop('Tags', 'multi_select', 0),
      prop('Due', 'date', 4),
    ];
    const csv = buildCsvExport(properties, [
      {
        values: {
          Name: 'A "quote",\r\nnext',
          Notes: 'line1\nline2',
          Qty: -12.345678901234,
          Done: true,
          Tags: ['red', 'blue'],
          Due: '2026-03-01/2026-03-05',
        },
      },
      { values: { Name: 'B', Qty: Number.NaN, Done: false, Tags: [] } },
    ]);
    expect(csv.startsWith('\uFEFF')).toBe(false);
    expect(parseCsv(csv)).toEqual([
      ['Name', 'Tags', 'Qty', 'Notes', 'Done', 'Due'],
      [
        'A "quote",\r\nnext',
        'red, blue',
        '-12.345678901234',
        'line1\nline2',
        'TRUE',
        '2026-03-01/2026-03-05',
      ],
      ['B', '', '', CSV_ABSENT_MARKER, 'FALSE', CSV_ABSENT_MARKER],
    ]);
    expect(
      buildCsvExport(
        [prop('Name', 'title', 0), prop('Note', 'text', 1)],
        [{ values: { Name: 'a,b', Note: 'say "hi"\nline2' } }],
      ),
    ).toBe('Name,Note\r\n"a,b","say ""hi""\nline2"\r\n');
    expect(orderCsvProperties(properties).map((p) => p.name)).toEqual([
      'Name',
      'Tags',
      'Qty',
      'Notes',
      'Done',
      'Due',
    ]);
  });

  it('formats numbers, booleans, labels, dates, and null/missing values without object leaks', () => {
    expect(formatCsvValue(0.12345678901234568, 'number')).toBe(String(0.12345678901234568));
    expect(formatCsvValue(-5, 'number')).toBe('-5');
    for (const bad of [Number.NaN, Infinity, -Infinity, '5', null, {}, []])
      expect(formatCsvValue(bad, 'number')).toBe('');
    expect(formatCsvValue(true, 'checkbox')).toBe('TRUE');
    expect(formatCsvValue(false, 'checkbox')).toBe('FALSE');
    expect(formatCsvValue(null, 'checkbox')).toBe('');
    expect(formatCsvValue(['a', 'b'], 'multi_select')).toBe('a, b');
    expect(formatCsvValue(null, 'multi_select')).toBe('');
    expect(formatCsvValue('2026-12-31T23:00:00Z', 'date')).toBe('2026-12-31T23:00:00Z');
    expect(formatCsvValue(null, 'title')).toBe('');
    expect(formatCsvValue(undefined, 'text')).toBe('');
    expect(formatCsvValue({ x: 1 }, 'rollup')).toBe('');
    expect(
      JSON.stringify([formatCsvValue({}, 'text'), formatCsvValue({}, 'number')]),
    ).not.toContain('[object Object]');
  });

  it('escapes formula prefixes in text, labels, and headers unless escape=none', () => {
    const cases: [string, string][] = [
      ['=1+1', "'=1+1"],
      ['+1', "'+1"],
      ['-5', "'-5"],
      ['@SUM(A1)', "'@SUM(A1)"],
      ['\tx', "'\tx"],
      ['\rx', `'\rx`],
      ['=A1,"b"', `'=A1,"b"`],
    ];
    for (const [raw, guarded] of cases) {
      for (const type of ['title', 'text', 'select', 'status', 'url', 'email', 'phone'] as const)
        expect(formatCsvValue(raw, type)).toBe(guarded);
      expect(formatCsvValue(raw, 'text', false)).toBe(raw);
      const properties = [prop(raw, 'text', 0)];
      expect(parseCsv(buildCsvExport(properties, [{ values: { [raw]: raw } }]))).toEqual([
        [guarded],
        [guarded],
      ]);
      expect(
        parseCsv(buildCsvExport(properties, [{ values: { [raw]: raw } }], { escape: false })),
      ).toEqual([[raw], [raw]]);
    }
    expect(formatCsvValue("'=already", 'text')).toBe("''=already");
    expect(formatCsvValue("'plain", 'text')).toBe("'plain");
    expect(formatCsvValue("''=already", 'text')).toBe("'''=already");
    expect(formatCsvValue('a=b', 'text')).toBe('a=b');
    expect(formatCsvValue(['=a', 'b'], 'multi_select')).toBe("'=a, b");
  });

  it('keeps export headers unique when guarded names collide with property names', () => {
    const properties = [prop('=Col', 'text', 0), prop("'=Col", 'text', 1)];
    const csv = buildCsvExport(properties, [{ values: { '=Col': 'a', "'=Col": 'b' } }]);
    expect(parseCsv(csv)).toEqual([
      ["'''=Col", "''=Col"],
      ['a', 'b'],
    ]);
  });

  it('quotes multi_select labels containing commas, quotes, or outer whitespace', () => {
    expect(formatCsvValue(['a,b', 'c'], 'multi_select')).toBe('"a,b", c');
    expect(formatCsvValue(['a "b"', 'c'], 'multi_select')).toBe('"a ""b""", c');
    expect(formatCsvValue([' a ', 'b'], 'multi_select')).toBe('" a ", b');
    expect(formatCsvValue(['=a,b', 'c'], 'multi_select')).toBe('"=a,b", c');
    const properties = [prop('Name', 'title', 0), prop('Tags', 'multi_select', 1)];
    const csv = buildCsvExport(properties, [{ values: { Name: 'Comma', Tags: ['a,b', 'c'] } }]);
    expect(csv).toBe('Name,Tags\r\nComma,"""a,b"", c"\r\n');
    expect(parseCsv(csv)).toEqual([
      ['Name', 'Tags'],
      ['Comma', '"a,b", c'],
    ]);
  });

  it('writes absent properties as the marker token distinct from present empty values', () => {
    const properties = [
      prop('Name', 'title', 0),
      prop('Notes', 'text', 1),
      prop('Tags', 'multi_select', 2),
    ];
    const marker = CSV_ABSENT_MARKER;
    const csv = buildCsvExport(properties, [
      { values: { Name: 'Empty values', Notes: '', Tags: [] } },
      { values: { Name: 'Omitted' } },
      { values: { Name: 'Marker', Notes: marker, Tags: [marker] } },
    ]);
    expect(csv).toBe(
      'Name,Notes,Tags\r\n' +
        'Empty values,,\r\n' +
        `Omitted,${marker},${marker}\r\n` +
        `Marker,${marker}${marker},${marker}${marker}\r\n`,
    );
    expect(parseCsv(csv)).toEqual([
      ['Name', 'Notes', 'Tags'],
      ['Empty values', '', ''],
      ['Omitted', marker, marker],
      ['Marker', marker + marker, marker + marker],
    ]);
  });

  it('builds safe ASCII fallback and RFC 5987 filename* without controls, slashes, or quotes', () => {
    expect(csvContentDisposition('a/b\\c"d\re\nf')).toBe(
      `attachment; filename="abcdef.csv"; filename*=UTF-8''abcdef.csv`,
    );
    const empty = csvContentDisposition('../\n"');
    expect(empty).toContain('filename="database.csv"');
    expect(empty).toContain(`filename*=UTF-8''database.csv`);
    const nonAscii = csvContentDisposition('Café "Timur" 🎉');
    expect(/^[\x20-\x7e]+$/.test(nonAscii)).toBe(true);
    expect(decodeURIComponent(nonAscii.split(`filename*=UTF-8''`)[1] ?? '')).toBe(
      'Café Timur 🎉.csv',
    );
    const fallback = /filename="([^"]*)"/.exec(nonAscii)?.[1] ?? '';
    for (const bad of ['/', '\\', '"', '\r', '\n']) expect(fallback).not.toContain(bad);
  });
});

describe('CSV export query parsing', () => {
  it('defaults limit to 50000, offset to 0, and escape to true', () => {
    expect(parseExportRowsQueryParams(new URLSearchParams(''))).toEqual({
      query: { limit: 50_000, offset: 0 },
      escape: true,
    });
    expect(
      parseExportRowsQueryParams(new URLSearchParams('escape=none&limit=50000&offset=1000000')),
    ).toEqual({
      query: { limit: 50_000, offset: 1_000_000 },
      escape: false,
    });
    expect(parseExportRowsQueryParams(new URLSearchParams('escape=other')).escape).toBe(true);
  });

  it('rejects invalid limit and offset with invalid_query', () => {
    const commonBad = [
      '',
      '-1',
      '+1',
      '1.5',
      '1e2',
      ' 1',
      '1 ',
      '0x10',
      'abc',
      '9'.repeat(400),
      '١',
    ];
    for (const raw of [...commonBad, '0']) {
      expect(
        failureOf(() => parseExportRowsQueryParams(new URLSearchParams({ limit: raw }))).code,
        raw,
      ).toBe('invalid_query');
      if (raw !== '0') {
        expect(
          failureOf(() => parseExportRowsQueryParams(new URLSearchParams({ offset: raw }))).code,
          raw,
        ).toBe('invalid_query');
      }
    }
    for (const qs of ['limit=50001', 'offset=1000001']) {
      expect(failureOf(() => parseExportRowsQueryParams(new URLSearchParams(qs))).code).toBe(
        'invalid_query',
      );
    }
  });

  it('uses the exact filter/sort parser and errors of list rows', () => {
    const valid = [
      'filterProp=Qty&op=gte&value=2&sortProp=Qty&order=desc',
      'filterProp=Notes&op=is_empty',
      'sortProp=Name&order=asc',
      'filterProp=Tags&op=contains&value=red',
    ];
    for (const qs of valid) {
      const sp = new URLSearchParams(qs);
      const list = parseListRowsQueryParams(sp);
      const exp = parseExportRowsQueryParams(sp).query;
      expect({ filter: exp.filter, sort: exp.sort }).toEqual({
        filter: list.filter,
        sort: list.sort,
      });
    }
    const invalid = [
      'order=up',
      'op=bad',
      'filterProp=Name',
      'filterProp=Name&op=eq',
      'op=eq&value=x',
      'value=x',
      `value=${encodeURIComponent('a\u0000b')}`,
      `value=${'x'.repeat(2001)}`,
    ];
    for (const qs of invalid) {
      const listErr = failureOf(() => parseListRowsQueryParams(new URLSearchParams(qs)));
      expect(failureOf(() => parseExportRowsQueryParams(new URLSearchParams(qs)))).toEqual(listErr);
      expect(listErr.code).toBe('invalid_query');
    }
  });
});

describe('CSV export over HTTP with the in-memory store', () => {
  it('returns RFC 4180 CSV with headers, escapes formulas by default, and is byte-identical on repeat', async () => {
    const s = await serveInMemory({ title: 'Café "Timur"/\n2026' });
    const sortedPath = s.csvPath + '?sortProp=Name&order=asc';
    const r1 = await s.get(sortedPath, ALICE);
    const r2 = await s.get(sortedPath, ALICE);
    expect(r1.status).toBe(200);
    expect(r1.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(r1.headers.get('x-truncated')).toBe('false');
    expect(r1.headers.get('cache-control')).toBe('no-store');
    expect(r1.text).toBe(r2.text);
    expect(r1.headers.get('content-disposition')).toBe(r2.headers.get('content-disposition'));
    expect(r1.headers.get('content-disposition')).not.toBeNull();

    const parsed = parseCsv(r1.text);
    expect(parsed).toHaveLength(6);
    expect(parsed[0]).toEqual(EXPECTED_HEADER);
    const row0 = parsed[1] ?? [];
    expect([row0[0], row0[1], row0[3], row0[4], row0[5], row0[10]]).toEqual([
      'Alpha',
      'say "hi",\r\nnext line',
      'TRUE',
      'Normal',
      'red, blue',
      "'+62 812 3456 7890",
    ]);
    const row1 = parsed[2] ?? [];
    expect([row1[1], row1[4], row1[3]]).toEqual(["'=SUM(A1)", "'=Urgent", 'FALSE']);

    const raw = await s.get(s.csvPath + '?sortProp=Name&order=asc&escape=none', ALICE);
    expect((parseCsv(raw.text)[2] ?? [])[1]).toBe('=SUM(A1)');
    expect(raw.text).not.toBe(r1.text);
    expect(HEADER_NAMES).toHaveLength(11);
  });

  it('matches list rows for filters and sorts and gives identical error status and bodies', async () => {
    const s = await serveInMemory();
    for (const qs of [
      'filterProp=Qty&op=gte&value=2&sortProp=Qty&order=desc',
      'filterProp=Notes&op=contains&value=HI',
      'filterProp=Done&op=eq&value=true&sortProp=Name&order=desc',
      'sortProp=Name&order=asc',
      'sortProp=Name&order=desc',
    ]) {
      const list = await s.get(`${s.rowsPath}?${qs}`, ALICE);
      const csv = await s.get(`${s.csvPath}?${qs}`, ALICE);
      expect(list.status).toBe(200);
      expect(csv.status).toBe(200);
      const rows = (list.json as { rows: { values: Record<string, unknown> }[] }).rows;
      const parsed = parseCsv(csv.text);
      expect(parsed[0]).toEqual(EXPECTED_HEADER);
      const expected = rows.map((row) =>
        EXPECTED_HEADER.map((name) =>
          formatCsvValue(row.values[name], TYPES_BY_NAME[name] ?? 'text'),
        ),
      );
      expect(parsed.slice(1)).toEqual(expected);
    }

    for (const qs of [
      'filterProp=Nope&op=eq&value=x',
      'filterProp=Qty&op=contains&value=x',
      'filterProp=Qty&op=eq&value=abc',
      'sortProp=Tags',
      'order=sideways',
      'filterProp=Name&op=eq',
    ]) {
      const list = await s.get(`${s.rowsPath}?${qs}`, ALICE);
      const csv = await s.get(`${s.csvPath}?${qs}`, ALICE);
      expect(csv.status).toBe(400);
      expect(csv.status).toBe(list.status);
      expect(csv.json).toEqual(list.json);
      expect((csv.json as { error: { code: string } }).error.code).toBe('invalid_query');
      expect(csv.headers.get('content-disposition')).toBeNull();
    }
  });

  it('pages with limit/offset and x-truncated, defaulting to 50000 rather than 200', async () => {
    const s = await serveInMemory({ rows: 5 });
    const qsBase = 'sortProp=Name&order=asc';
    for (const [suffix, count, truncated] of [
      ['', 5, 'false'],
      [`?${qsBase}&limit=2`, 2, 'true'],
      [`?${qsBase}&limit=2&offset=2`, 2, 'true'],
      [`?${qsBase}&limit=2&offset=4`, 1, 'false'],
      [`?${qsBase}&limit=2&offset=5`, 0, 'false'],
      [`?${qsBase}&offset=3`, 2, 'false'],
      [`?${qsBase}&limit=50000`, 5, 'false'],
    ] as [string, number, string][]) {
      const res = await s.get(s.csvPath + suffix, ALICE);
      expect(res.status).toBe(200);
      expect(res.headers.get('x-truncated')).toBe(truncated);
      expect(parseCsv(res.text)).toHaveLength(count + 1);
    }

    const spy = vi.spyOn(s.databaseRowsStore, 'exportRows');
    for (const bad of [
      'limit=0',
      'limit=50001',
      'limit=1.5',
      'limit=-1',
      'limit=',
      'offset=-1',
      'offset=1000001',
      'offset=abc',
    ]) {
      const res = await s.get(`${s.csvPath}?${bad}`, ALICE);
      expect(res.status).toBe(400);
      expect((res.json as { error: { code: string } }).error.code).toBe('invalid_query');
    }
    expect(spy).not.toHaveBeenCalled();

    const big = await serveInMemory({ rows: 0 });
    for (let start = 0; start < 205; start += 50) {
      const items = Array.from({ length: Math.min(50, 205 - start) }, (_, k) => ({
        values: { Name: `Item ${String(start + k).padStart(4, '0')}`, Qty: start + k },
      }));
      const added = await fetchReply(big.base, big.root + '/bulk-rows', 'POST', ALICE, { items });
      expect(added.status).toBe(201);
    }
    const all = await big.get(big.csvPath + '?sortProp=Name&order=asc', ALICE);
    expect(parseCsv(all.text)).toHaveLength(206);
    expect(all.headers.get('x-truncated')).toBe('false');
    const page = await big.get(big.csvPath + '?sortProp=Name&order=asc&limit=201', ALICE);
    expect(parseCsv(page.text)).toHaveLength(202);
    expect(page.headers.get('x-truncated')).toBe('true');
  });

  it('checks access exactly like list rows and never leaks title or content-disposition on denial', async () => {
    const s = await serveInMemory({ title: 'Top Secret "Café"' });
    await s.store.putDatabaseGrant(ALICE_ID, s.ws, s.dbId, BOB_ID, 'none');
    const missingRoot = `/v1/workspaces/${s.ws}/data-sources/${randomUUID()}`;
    const badWs = `/v1/workspaces/not-uuid/data-sources/${s.ds}`;
    const badDs = `/v1/workspaces/${s.ws}/data-sources/not-uuid`;
    const pairs: [string, string, string, number, string][] = [
      [s.csvPath, s.rowsPath, BOB, 404, 'data_source_not_found'],
      [s.csvPath, s.rowsPath, CAROL, 404, 'workspace_not_found'],
      [missingRoot + '/rows.csv', missingRoot + '/rows', ALICE, 404, 'data_source_not_found'],
      [badWs + '/rows.csv', badWs + '/rows', ALICE, 400, 'invalid_workspace_id'],
      [badDs + '/rows.csv', badDs + '/rows', ALICE, 400, 'invalid_data_source_id'],
    ];
    for (const [csvPath, listPath, token, status, code] of pairs) {
      const csv = await s.get(csvPath, token);
      const list = await s.get(listPath, token);
      expect(csv.status).toBe(status);
      expect(list.status).toBe(status);
      expect(csv.text).toBe(list.text);
      expect((csv.json as { error: { code: string } }).error.code).toBe(code);
      expect(csv.headers.get('content-disposition')).toBeNull();
      expect(csv.text).not.toContain('Top Secret');
      for (const value of csv.headers.values()) expect(value).not.toContain('Top Secret');
    }
    const noAuth = await s.get(s.csvPath);
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers.get('content-disposition')).toBeNull();

    await s.store.putDatabaseGrant(ALICE_ID, s.ws, s.dbId, BOB_ID, 'read');
    expect((await s.get(s.csvPath, BOB)).status).toBe(200);

    const inner = createInMemoryDatabaseRowsStore();
    const legacyOnly: DatabaseRowsStore = {
      createDatabase: inner.createDatabase,
      addRow: inner.addRow,
      listRows: inner.listRows,
    };
    const server = createApiServer({ databaseRowsStore: legacyOnly });
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    if (addr === null || typeof addr === 'string') throw new Error('No TCP address');
    const custom = await fetchReply(`http://127.0.0.1:${addr.port}`, s.csvPath, 'GET', ALICE);
    expect(custom.status).toBe(404);
    expect(custom.headers.get('content-disposition')).toBeNull();
  });

  it('does not shadow rows, row items, bulk-rows, or rows/query, and only allows GET', async () => {
    const s = await serveInMemory({ rows: 2 });
    const list = await s.get(s.rowsPath, ALICE);
    expect(list.status).toBe(200);
    expect(list.headers.get('content-type')).toContain('application/json');
    const first = (list.json as { rows: { id: string }[] }).rows[0];
    const item = await s.get(`${s.rowsPath}/${first?.id ?? ''}`, ALICE);
    expect(item.status).toBe(200);
    expect(item.headers.get('content-type')).toContain('application/json');
    expect((await s.get(s.csvPath, ALICE)).headers.get('content-type')).toBe(
      'text/csv; charset=utf-8',
    );

    const wrongMethod = await fetchReply(s.base, s.csvPath, 'PUT', ALICE, {});
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get('allow')).toBe('GET, POST');
    expect(wrongMethod.headers.get('content-type')).toContain('application/json');
    expect((await fetchReply(s.base, s.rowsPath + '/query', 'POST', ALICE, {})).status).toBe(200);
    expect(
      (
        await fetchReply(s.base, s.root + '/bulk-rows', 'POST', ALICE, {
          items: [{ values: { Name: 'Bulk' } }],
        })
      ).status,
    ).toBe(201);
  });

  it('validates direct store paging and filter calls against export bounds', async () => {
    const s = await serveInMemory({ rows: 2 });
    for (const query of [
      { limit: 0, offset: 0 },
      { limit: 50_001, offset: 0 },
      { limit: 1.5, offset: 0 },
      { limit: Number.NaN, offset: 0 },
      { limit: 1, offset: -1 },
      { limit: 1, offset: 1_000_001 },
      { limit: 1, offset: 0, filter: { prop: 'Qty', op: 'contains', value: '1' } },
      { limit: 1, offset: 0, sort: { prop: 'Tags', order: 'asc' } },
    ]) {
      await expect(callStoreExport(s.store, ALICE_ID, s.ws, s.ds, query)).rejects.toMatchObject({
        code: 'invalid_query',
      });
    }
    const ok = await callStoreExport(s.store, ALICE_ID, s.ws, s.ds, { limit: 50_000, offset: 0 });
    expect(ok.rows).toHaveLength(2);
    expect(ok.truncated).toBe(false);
  });
});

describe('Postgres store CSV export seam', () => {
  const PROPS_SQL_ROWS = [
    { name: 'Qty', type: 'number' },
    { name: 'Name', type: 'title' },
  ];
  const LIST_PROPS_ROWS = [
    { name: 'Qty', type: 'number', position: 0 },
    { name: 'Name', type: 'title', position: 1 },
  ];
  const ROW_SELECT_PREFIX = 'SELECT r.id, r.page_id, r.values FROM rows r';

  function fakePg(options: { access?: string; found?: number } = {}) {
    const ws = randomUUID();
    const ds = randomUUID();
    const titleReads: string[] = [];
    const rowReads: { sql: string; params: unknown[] }[] = [];
    const access = options.access ?? 'manage';
    const found = options.found ?? 3;
    const client = {
      query: async (sql: string, params: unknown[] = []) => {
        if (sql === MEMBERSHIP_SQL) return { rows: [{ ok: 1 }] };
        if (sql === DATA_SOURCE_ID_SQL)
          return { rows: access === 'missing' ? [] : [{ id: ds, access_level: access }] };
        if (sql === DATA_SOURCE_PROPERTIES_SQL) return { rows: PROPS_SQL_ROWS };
        if (sql === EXPORT_DATABASE_TITLE_SQL) {
          titleReads.push(sql);
          return { rows: [{ title: 'PG Title' }] };
        }
        if (sql === LIST_DATA_SOURCE_PROPERTIES_SQL) return { rows: LIST_PROPS_ROWS };
        if (sql.startsWith(ROW_SELECT_PREFIX)) {
          rowReads.push({ sql, params });
          return {
            rows: Array.from({ length: found }, (_, i) => ({
              id: `r${i}`,
              page_id: `p${i}`,
              values: { Name: `Row ${i}`, Qty: i },
            })),
          };
        }
        return { rows: [] };
      },
      release: () => undefined,
    };
    const pool = { connect: async () => client } as unknown as Pool;
    return { store: createPostgresDatabaseRowsStore({ pool }), ws, ds, titleReads, rowReads };
  }

  it('uses one buildListRowsSql query with limit + 1 and offset and cuts before returning rows', async () => {
    const f = fakePg({ found: 3 });
    const result = await callStoreExport(f.store, ALICE_ID, f.ws, f.ds, {
      limit: 2,
      offset: 4,
      filter: { prop: 'Qty', op: 'gt', value: '0' },
      sort: { prop: 'Name', order: 'desc' },
    });
    expect(result.title).toBe('PG Title');
    expect(result.truncated).toBe(true);
    expect(result.rows.map((r) => r.values['Qty'])).toEqual([0, 1]);
    expect(result.properties.map((p) => p.name)).toEqual(['Qty', 'Name']);
    expect(f.rowReads).toHaveLength(1);
    expect(f.rowReads[0]?.sql).toContain('ORDER BY (r.values ->> ');
    expect(f.rowReads[0]?.sql).toContain('LIMIT ');
    expect(f.rowReads[0]?.params.at(-3)).toBe(3);
    expect(f.rowReads[0]?.params.at(-2)).toBe(4);

    const last = fakePg({ found: 2 });
    expect(
      (await callStoreExport(last.store, ALICE_ID, last.ws, last.ds, { limit: 2, offset: 0 }))
        .truncated,
    ).toBe(false);
  });

  it('denies access or invalid filters before reading title or rows', async () => {
    for (const access of ['none', 'missing']) {
      const f = fakePg({ access });
      await expect(
        callStoreExport(f.store, ALICE_ID, f.ws, f.ds, { limit: 10, offset: 0 }),
      ).rejects.toMatchObject({
        code: 'data_source_not_found',
        message: 'Not found',
      });
      expect(f.titleReads).toHaveLength(0);
      expect(f.rowReads).toHaveLength(0);
    }
    const badFilter = fakePg();
    await expect(
      callStoreExport(badFilter.store, ALICE_ID, badFilter.ws, badFilter.ds, {
        limit: 10,
        offset: 0,
        filter: { prop: 'Qty', op: 'contains', value: '1' },
      }),
    ).rejects.toMatchObject({ code: 'invalid_query' });
    expect(badFilter.titleReads).toHaveLength(0);
    expect(badFilter.rowReads).toHaveLength(0);
  });
});
