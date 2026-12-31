import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request as httpRequest, type Server } from 'node:http';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import {
  CSV_IMPORT_MAX_BYTES,
  CSV_IMPORT_MAX_FAILURES,
  CSV_IMPORT_MAX_FIELDS,
  CSV_IMPORT_MAX_ROWS,
  CsvParseError,
  isCsvContentType,
  parseCsvCells,
  parseCsvRecords,
  planCsvImport,
} from '../src/csv-import';
import { CSV_ABSENT_MARKER } from '../src/csv-export';
import type {
  DatabasePropertyDto,
  DatabasePropertyType,
  DatabaseRowsStore,
} from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import {
  DATA_SOURCE_ID_SQL,
  DATA_SOURCE_PROPERTIES_SQL,
  INSERT_DATABASE_ROW_SQL,
  INSERT_ROW_PAGE_SQL,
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

type PropSeed = { name: string; type: DatabasePropertyType };
type Reply = { status: number; headers: Headers; text: string; json: unknown };

const PROPS: PropSeed[] = [
  { name: 'Name', type: 'title' },
  { name: 'Notes', type: 'text' },
  { name: 'Qty', type: 'number' },
  { name: 'Done', type: 'checkbox' },
  { name: 'Tag', type: 'select' },
  { name: 'Tags', type: 'multi_select' },
  { name: 'Stage', type: 'status' },
  { name: 'Due', type: 'date' },
  { name: 'Link', type: 'url' },
  { name: 'Mail', type: 'email' },
  { name: 'Tel', type: 'phone' },
];

const prop = (name: string, type: DatabasePropertyType, position: number): DatabasePropertyDto => ({
  name,
  type,
  position,
});

const ERROR_PROPS: DatabasePropertyDto[] = [
  prop('Name', 'title', 0),
  prop('Qty', 'number', 1),
  prop('Done', 'checkbox', 2),
  prop('Tags', 'multi_select', 3),
  prop('Due', 'date', 4),
  prop('Tag', 'select', 5),
];

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  if (server.listening) await new Promise((resolve) => server.close(resolve));
}

afterEach(async () => {
  for (const server of servers.splice(0)) await closeServer(server);
});

function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  return once(server, 'listening').then(() => {
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('No TCP address');
    return `http://127.0.0.1:${address.port}`;
  });
}

async function postCsv(
  base: string,
  path: string,
  body: string | Buffer,
  token: string | null = ALICE,
  contentType: string | undefined = 'text/csv',
): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (token !== null) headers['authorization'] = token;
  if (contentType !== undefined) headers['content-type'] = contentType;
  const res = await fetch(base + path, {
    method: 'POST',
    headers,
    body: body as BodyInit,
  });
  const text = await res.text();
  const json =
    text !== '' && (res.headers.get('content-type') ?? '').includes('application/json')
      ? JSON.parse(text)
      : undefined;
  return { status: res.status, headers, text, json };
}

function rawHttp(
  url: string,
  path: string,
  headers: Record<string, string>,
  chunks: Buffer[],
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
}> {
  const target = new URL(url + path);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method: 'POST',
        headers,
      },
      (res) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(parts).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    for (const chunk of chunks) req.write(chunk);
    req.end();
  });
}

async function serveRows(options: { corsOrigin?: string; omitImport?: boolean } = {}) {
  const ws = randomUUID();
  const otherWs = randomUUID();
  const store = createInMemoryDatabaseRowsStore({
    workspaces: [
      { id: ws, memberIds: [ALICE_ID, BOB_ID] },
      { id: otherWs, memberIds: [ALICE_ID] },
    ],
  });
  const created = await store.createDatabase(ALICE_ID, ws, {
    title: 'Tasks',
    properties: PROPS,
  });
  const secretDb = await store.createDatabase(ALICE_ID, ws, {
    title: 'SecretColumnsDb',
    properties: [
      { name: 'SecretTitle', type: 'title' },
      { name: 'SecretColumn', type: 'number' },
    ],
  });
  const otherDb = await store.createDatabase(ALICE_ID, otherWs, {
    title: 'OtherWsDb',
    properties: [{ name: 'Name', type: 'title' }],
  });
  const rowsStore: DatabaseRowsStore = options.omitImport
    ? {
        createDatabase: store.createDatabase,
        addRow: store.addRow,
        listRows: store.listRows,
      }
    : store;
  const server = createApiServer({
    databaseRowsStore: rowsStore,
    ...(options.corsOrigin === undefined ? {} : { corsOrigin: options.corsOrigin }),
  });
  servers.push(server);
  const base = await listen(server);
  const root = `/v1/workspaces/${ws}/data-sources/${created.dataSourceId}`;
  return {
    store,
    base,
    ws,
    otherWs,
    dbId: created.id,
    ds: created.dataSourceId,
    root,
    csvPath: root + '/rows.csv',
    rowsPath: root + '/rows',
    secretDb,
    otherDb,
  };
}

async function rowValuesOf(
  store: ReturnType<typeof createInMemoryDatabaseRowsStore>,
  userId: string,
  ws: string,
  ds: string,
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  let offset = 0;
  for (;;) {
    const page = await store.listRows(userId, ws, ds, { page: { limit: 200, offset } });
    for (const row of page.rows) out.push(row.values);
    if (page.nextOffset === undefined || page.nextOffset === null) return out;
    offset = page.nextOffset;
  }
}

describe('CSV content type and RFC 4180 parser', () => {
  it('accepts text/csv with optional UTF-8 charset case-insensitively and rejects others', () => {
    for (const ok of [
      'text/csv',
      'TEXT/CSV',
      'text/csv; charset=utf-8',
      'text/csv;charset=UTF-8',
      'Text/Csv ; Charset = "utf-8"',
      'TEXT/CSV; CHARSET=UTF-8',
    ]) {
      expect(isCsvContentType(ok)).toBe(true);
    }
    for (const bad of [
      undefined,
      '',
      'application/json',
      'text/plain',
      'application/octet-stream',
      'application/csv',
      'text/csv; charset=latin1',
      'text/csv; charset=iso-8859-1',
      'text/csv; foo=bar',
      'text/csv;',
      'text/csvx',
    ]) {
      expect(isCsvContentType(bad)).toBe(false);
    }
  });

  it('parses commas, line endings, final unterminated record, multiline quotes, and doubled quotes', () => {
    const text =
      '﻿Name,Notes\r\nAlpha,"say ""hi"",\r\nnext line"\nBeta,"plain\nsecond"\r\nLast,"no trailing break"';
    expect(parseCsvRecords(text)).toEqual([
      ['Name', 'Notes'],
      ['Alpha', 'say "hi",\r\nnext line'],
      ['Beta', 'plain\nsecond'],
      ['Last', 'no trailing break'],
    ]);
    expect(parseCsvRecords('a,b\n1,2')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
    expect(parseCsvRecords('a,b\r\n1,2\r\n')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
    expect(parseCsvRecords('\uFEFF"Name",Qty\n"\uFEFFkept",3')).toEqual([
      ['Name', 'Qty'],
      ['\uFEFFkept', '3'],
    ]);
  });

  it('ignores empty physical lines only at EOF and preserves interior empty-field records', () => {
    expect(parseCsvRecords('Name,Qty\r\n\r\nA,1\n\n\r\n')).toEqual([
      ['Name', 'Qty'],
      [''],
      ['A', '1'],
    ]);
    expect(parseCsvRecords('\n\r\nName,Qty\r\n\r\nA,1\n\n\r\n')).toEqual([
      [''],
      [''],
      ['Name', 'Qty'],
      [''],
      ['A', '1'],
    ]);
    expect(parseCsvRecords('Name\r\n""\r\n')).toEqual([['Name'], ['']]);
    expect(parseCsvRecords(',,')).toEqual([['', '', '']]);
    expect(parseCsvRecords('')).toEqual([]);
    expect(parseCsvCells('Name,Notes\r\n"",\r\n')).toEqual([
      [
        { text: 'Name', quoted: false },
        { text: 'Notes', quoted: false },
      ],
      [
        { text: '', quoted: true },
        { text: '', quoted: false },
      ],
    ]);
  });

  it('rejects bare quotes, spaces after closing quotes, bare CR, and unclosed quotes with line numbers', () => {
    const cases: { text: string; line: number; part: string }[] = [
      { text: 'Name,Qty\nGood,1\nBad"quote,2\n', line: 3, part: 'unquoted' },
      { text: 'Name,Qty\n"Alpha" ,2\n', line: 2, part: 'closing quote' },
      { text: 'Name,Qty\n"Alpha"x,2\n', line: 2, part: 'closing quote' },
      { text: 'Name,Qty\n "Alpha",2\n', line: 2, part: 'unquoted' },
      { text: 'Name,Qty\n"Alpha"\t,2\n', line: 2, part: 'closing quote' },
      { text: 'Name,Qty\nAlpha,2\rBeta,3', line: 2, part: 'carriage return' },
      { text: 'Name,Qty\n"unclosed\nstill open', line: 2, part: 'Unclosed quoted field' },
    ];
    for (const item of cases) {
      let caught: unknown;
      try {
        parseCsvRecords(item.text);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(CsvParseError);
      expect(caught).toMatchObject({ code: 'invalid_csv', line: item.line });
      expect((caught as Error).message).toContain(`line ${item.line}`);
      expect((caught as Error).message).toContain(item.part);
    }
  });

  it('stops early once maxRecords non-blank records are exceeded', () => {
    const many = 'h\n' + Array.from({ length: 50 }, (_, i) => `r${i}`).join('\n');
    expect(parseCsvRecords(many, 51)).toHaveLength(51);
    expect(() => parseCsvRecords(many, 50)).toThrowError(
      expect.objectContaining({ code: 'too_many_rows' }),
    );
  });

  it('rejects a huge single-record CSV with the field limit in linear time', () => {
    const maxFields = 'a,'.repeat(CSV_IMPORT_MAX_FIELDS - 1) + 'a';
    expect(parseCsvRecords(maxFields)).toHaveLength(1);
    expect(parseCsvRecords(maxFields)[0]).toHaveLength(CSV_IMPORT_MAX_FIELDS);
    const huge = 'a,'.repeat(1_000_000) + 'a';
    const started = Date.now();
    let caught: unknown;
    try {
      parseCsvRecords(huge);
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: 'too_many_fields' });
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('CSV mapping and value conversion', () => {
  it('matches trimmed case-sensitive headers, title aliases, and exact property name precedence', () => {
    const props = [
      prop('Task', 'title', 0),
      prop('Name', 'text', 1),
      prop('title', 'text', 2),
      prop('Qty', 'number', 3),
    ];
    const viaExact = planCsvImport(
      props,
      [
        [' Task ', ' Name ', 'title', 'Qty'],
        ['Real', 'ExactText', 'ExactTitle', '7'],
      ],
      { atomic: false },
    );
    expect(viaExact.validItems[0]?.values).toEqual({
      Task: 'Real',
      Name: 'ExactText',
      title: 'ExactTitle',
      Qty: 7,
    });
    expect(viaExact['skippedColumns']).toEqual([]);

    const viaAlias = planCsvImport(
      [prop('Task', 'title', 0), prop('Qty', 'number', 1)],
      [
        ['Name', ' Qty '],
        ['From Name', '3'],
      ],
      { atomic: false },
    );
    expect(viaAlias.validItems[0]?.values).toEqual({ Task: 'From Name', Qty: 3 });

    const headerTitle = planCsvImport(
      [prop('Task', 'title', 0)],
      [
        ['title', 'Name'],
        ['Lower', 'Ignored'],
      ],
      { atomic: false },
    );
    expect(headerTitle.validItems[0]?.values).toEqual({ Task: 'Lower' });

    const caseMismatch = planCsvImport(
      props,
      [
        ['task', 'QTY'],
        ['lowercase', '9'],
      ],
      { atomic: false },
    );
    expect(caseMismatch['skippedColumns']).toEqual(['task', 'QTY']);
    expect(caseMismatch.warnings).toHaveLength(1);
  });

  it('reports unknown and non-writable headers in skippedColumns and never creates properties', () => {
    const props = [
      prop('Name', 'title', 0),
      prop('Created', 'created_time', 1),
      prop('F', 'formula', 2),
      prop('R', 'rollup', 3),
      prop('Rel', 'relation', 4),
    ];
    const plan = planCsvImport(
      props,
      [
        ['Name', 'Mystery', 'Mystery', 'Created', 'F', 'R', 'Rel', ' name '],
        ['A', 'x', 'y', '2026-01-01', '1', '2', 'uuid', 'z'],
      ],
      { atomic: false },
    );
    expect(plan['skippedColumns']).toEqual(['Mystery', 'Created', 'F', 'R', 'Rel', 'name']);
    expect(plan.failed).toBe(0);
    expect(plan.validItems[0]?.values).toEqual({ Name: 'A' });
  });

  it('converts numbers, checkboxes, multi_select, select/status, dates, and text limits strictly', () => {
    const good = planCsvImport(
      ERROR_PROPS,
      [
        ['Name', 'Qty', 'Done', 'Tags', 'Due', 'Tag'],
        ['Keep spaces ', ' 12 ', 'YeS', ' a, b ,c ', '2026-03-01', 'Hi'],
        ['N2', '-3.5', '0', 'solo', '2026-03-01t23:15:00z', 'S'],
      ],
      { atomic: false },
    );
    expect(good.failed).toBe(0);
    expect(good.validItems[0]?.values).toEqual({
      Name: 'Keep spaces ',
      Qty: 12,
      Done: true,
      Tags: ['a', 'b', 'c'],
      Due: '2026-03-01',
      Tag: 'Hi',
    });
    expect(good.validItems[1]?.values).toEqual({
      Name: 'N2',
      Qty: -3.5,
      Done: false,
      Tags: ['solo'],
      Due: '2026-03-01',
      Tag: 'S',
    });

    const emptyCells = planCsvImport(
      ERROR_PROPS,
      [
        ['Name', 'Qty', 'Done', 'Tags', 'Due', 'Tag'],
        ['Empty', '', '', '', '', ''],
      ],
      { atomic: false },
    );
    expect(emptyCells.validItems[0]?.values).toEqual({ Name: 'Empty', Tags: [] });
    expect(emptyCells.validItems[0]?.pageTitle).toBe('Empty');

    const badCases: string[][] = [
      ['Bad,NaN', 'NaN', 'true', 'a', '2026-01-01', 'x'],
      ['Bad,Infinity', 'Infinity', 'true', 'a', '2026-01-01', 'x'],
      ['Bad,hex', '0x10', 'true', 'a', '2026-01-01', 'x'],
      ['Bad,overflow', '1e999', 'true', 'a', '2026-01-01', 'x'],
      ['Bad,cb', '1', 'maybe', 'a', '2026-01-01', 'x'],
      ['Bad,cb2', '1', '2', 'a', '2026-01-01', 'x'],
      ['Bad,ms', '1', 'true', 'a,,b', '2026-01-01', 'x'],
      ['Bad,msdup', '1', 'true', 'a, a', '2026-01-01', 'x'],
      [
        'Bad,mslong',
        '1',
        'true',
        Array.from({ length: 21 }, (_, i) => `t${i}`).join(','),
        '2026-01-01',
        'x',
      ],
      ['Bad,label', '1', 'true', 'a', '2026-01-01', 'x'.repeat(201)],
      ['Bad,date', '1', 'true', 'a', '2026-02-30', 'x'],
      ['Bad,datetime', '1', 'true', 'a', '2026-02-30T10:00:00Z', 'x'],
      ['Bad,month', '1', 'true', 'a', '2026-13-01', 'x'],
      ['x'.repeat(501), '1', 'true', 'a', '2026-01-01', 'x'],
    ];
    const bad = planCsvImport(
      ERROR_PROPS,
      [['Name', 'Qty', 'Done', 'Tags', 'Due', 'Tag'], ...badCases],
      { atomic: false },
    );
    expect(bad.failed).toBe(badCases.length);
    expect(bad.validItems).toHaveLength(0);
    expect(bad.failures).toHaveLength(badCases.length);
    bad.failures.forEach((failure, index) => {
      expect(failure.row).toBe(index + 1);
      expect(failure.reason.length).toBeGreaterThan(0);
      expect(failure.reason.length).toBeLessThan(200);
    });
  });

  it('keeps present empty text/multi_select values, omits marker cells, and unguards formula prefixes', () => {
    const props = [
      prop('Name', 'title', 0),
      prop('Notes', 'text', 1),
      prop('Tags', 'multi_select', 2),
      prop('Qty', 'number', 3),
      prop('Tag', 'select', 4),
      prop('Tel', 'phone', 5),
    ];
    const plan = planCsvImport(
      props,
      [
        ['Name', 'Notes', 'Tags', 'Qty', 'Tag', 'Tel'],
        ['Blank', '', '', '', '', ''],
        ['Short'],
        ['Partial', ''],
        ['Literal', "'plain"],
        ["'=A1", "'=SUM(A1)", "'=red, +blue", '', "'=Urgent", "'+62 812 3456 7890"],
        ["''=A1", "''=SUM(A1)", "''=red, 'plain", '', "''=Urgent", '0812 3456 7890'],
      ],
      { atomic: false },
    );
    expect(plan.failed).toBe(0);
    expect(plan.validItems.map((item) => item.values)).toEqual([
      { Name: 'Blank', Notes: '', Tags: [] },
      { Name: 'Short' },
      { Name: 'Partial', Notes: '' },
      { Name: 'Literal', Notes: "'plain" },
      {
        Name: '=A1',
        Notes: '=SUM(A1)',
        Tags: ['=red', '+blue'],
        Tag: '=Urgent',
        Tel: '+62 812 3456 7890',
      },
      {
        Name: "'=A1",
        Notes: "'=SUM(A1)",
        Tags: ["'=red", "'plain"],
        Tag: "'=Urgent",
        Tel: '0812 3456 7890',
      },
    ]);

    const guardedHeader = planCsvImport([prop('=Col', 'text', 0)], [["'=Col"], ["'=value"]], {
      atomic: false,
    });
    expect(guardedHeader.validItems[0]?.values).toEqual({ '=Col': '=value' });
    const literalHeader = planCsvImport([prop("'=Col", 'text', 0)], [["''=Col"], ["''=value"]], {
      atomic: false,
    });
    expect(literalHeader.validItems[0]?.values).toEqual({ "'=Col": "'=value" });
    const exactHeader = planCsvImport([prop("'=Col", 'text', 0)], [["'=Col"], ['exact']], {
      atomic: false,
    });
    expect(exactHeader.validItems[0]?.values).toEqual({ "'=Col": 'exact' });
    const both = planCsvImport(
      [prop("'=Col", 'text', 0), prop('=Col', 'text', 1)],
      [
        ["'''=Col", "''=Col"],
        ['guarded', 'literal'],
      ],
      { atomic: false },
    );
    expect(both.validItems[0]?.values).toEqual({ '=Col': 'guarded', "'=Col": 'literal' });
    const bothLiteral = planCsvImport(
      [prop("'=Col", 'text', 0), prop('=Col', 'text', 1)],
      [["'=Col"], ['literal']],
      { atomic: false },
    );
    expect(bothLiteral.validItems[0]?.values).toEqual({ "'=Col": 'literal' });
    const unknownGuarded = planCsvImport([prop('=Col', 'text', 0)], [["''=Col"], ['x']], {
      atomic: false,
    });
    expect(unknownGuarded['skippedColumns']).toEqual(["''=Col"]);
    expect(unknownGuarded.validItems[0]?.values).toEqual({});
  });

  it('treats quoted empty fields as present empty values and marker cells as absent', () => {
    const props = [
      prop('Name', 'title', 0),
      prop('Notes', 'text', 1),
      prop('Tags', 'multi_select', 2),
    ];
    const marker = CSV_ABSENT_MARKER;
    const presence = planCsvImport(
      props,
      parseCsvCells(
        'Name,Notes,Tags\r\n' +
          'Quoted,"",""\r\n' +
          'Blank,,\r\n' +
          'Short\r\n' +
          `Absent,${marker},${marker}\r\n` +
          `Escaped,${marker}${marker},${marker}${marker}\r\n`,
      ),
      { atomic: false },
    );
    expect(presence.validItems.map((item) => item.values)).toEqual([
      { Name: 'Quoted', Notes: '', Tags: [] },
      { Name: 'Blank', Notes: '', Tags: [] },
      { Name: 'Short' },
      { Name: 'Absent' },
      { Name: 'Escaped', Notes: marker, Tags: [marker] },
    ]);
  });

  it('splits multi_select labels with quoted commas, quotes, and outer whitespace', () => {
    const props = [prop('Name', 'title', 0), prop('Tags', 'multi_select', 1)];
    const plan = planCsvImport(
      props,
      [
        ['Name', 'Tags'],
        ['Plain', 'red, blue'],
        ['Comma', '"a,b", c'],
        ['Quote', '"a""b", c'],
        ['Spaces', '" a ", b'],
        ['Formula', "'=a,b, c"],
      ],
      { atomic: false },
    );
    expect(plan.failed).toBe(0);
    expect(plan.validItems.map((item) => item.values)).toEqual([
      { Name: 'Plain', Tags: ['red', 'blue'] },
      { Name: 'Comma', Tags: ['a,b', 'c'] },
      { Name: 'Quote', Tags: ['a"b', 'c'] },
      { Name: 'Spaces', Tags: [' a ', 'b'] },
      { Name: 'Formula', Tags: ['=a', 'b', 'c'] },
    ]);
  });

  it('keeps failures capped at 100 with exact failed totals and 1-based data row numbers', () => {
    const rows: string[][] = [
      ['Name', 'Qty'],
      ['Good 0', '1'],
      ['Good 1', '2'],
    ];
    for (let i = 1; i <= 150; i += 1) rows.push([`Bad ${i}`, 'not-a-number']);
    const plan = planCsvImport([prop('Name', 'title', 0), prop('Qty', 'number', 1)], rows, {
      atomic: false,
    });
    expect(plan.failed).toBe(150);
    expect(plan.failures).toHaveLength(CSV_IMPORT_MAX_FAILURES);
    expect(plan.failures[0]).toEqual(expect.objectContaining({ row: 3 }));
    expect(plan.failures[99]?.row).toBe(102);
    expect(plan.validItems).toHaveLength(2);
  });

  it('falls back to Row N titles once with a single warning, and honors titleColumn only when unmapped', () => {
    const props = [prop('Task', 'title', 0), prop('Qty', 'number', 1)];
    const fallback = planCsvImport(
      props,
      [
        ['Qty', 'Other'],
        ['5', 'x'],
        ['bad', 'y'],
        ['7', 'z'],
      ],
      { atomic: false },
    );
    expect(fallback.warnings).toHaveLength(1);
    expect(fallback.warnings[0]).toContain('Row 1');
    expect(fallback.validItems.map((v) => v.pageTitle)).toEqual(['Row 1', 'Row 3']);
    expect(fallback.failures).toEqual([{ row: 2, reason: 'Invalid number in column "Qty"' }]);

    const explicit = planCsvImport(
      props,
      [
        ['Extra', 'Qty'],
        ['T1', '1'],
        ['T2', '2'],
      ],
      { titleColumn: 'Extra', atomic: false },
    );
    expect(explicit.warnings).toEqual([]);
    expect(explicit['skippedColumns']).toEqual([]);
    expect(explicit.validItems.map((v) => v.pageTitle)).toEqual(['T1', 'T2']);
    expect(explicit.validItems[0]?.values).toEqual({ Task: 'T1', Qty: 1 });

    const missingHeader = planCsvImport(props, [['Qty'], ['5']], {
      titleColumn: 'Nope',
      atomic: false,
    });
    expect(missingHeader.warnings).toHaveLength(1);
    expect(missingHeader.validItems[0]?.pageTitle).toBe('Row 1');

    const mappedWinsOverParam = planCsvImport(
      props,
      [
        ['Task', 'Extra'],
        ['Mapped', 'FromParam'],
      ],
      { titleColumn: 'Extra', atomic: false },
    );
    expect(mappedWinsOverParam.validItems[0]?.pageTitle).toBe('Mapped');
    expect(mappedWinsOverParam.warnings).toEqual([]);
  });

  it('validates url, email, and phone columns with API rules', () => {
    const props = [
      prop('Name', 'title', 0),
      prop('Link', 'url', 1),
      prop('Mail', 'email', 2),
      prop('Tel', 'phone', 3),
    ];
    const plan = planCsvImport(
      props,
      [
        ['Name', 'Link', 'Mail', 'Tel'],
        ['Ok', 'https://example.com/x', 'a@example.com', '0812 3456 7890'],
        ['BadUrl', 'javascript:alert(1)', 'a@example.com', '0812 3456 7890'],
      ],
      { atomic: false },
    );
    expect(plan.failed).toBe(1);
    expect(plan.failures[0]).toEqual({ row: 2, reason: 'Bad value: Link' });
    expect(plan.validItems).toHaveLength(1);
  });
});

describe('CSV import HTTP endpoint on in-memory store', () => {
  it('imports RFC 4180 CSV with BOM and charset variants and returns documented statuses and summary', async () => {
    const s = await serveRows();
    for (const contentType of ['text/csv', 'text/csv; charset=utf-8', 'TEXT/CSV; CHARSET=UTF-8']) {
      const before = await s.store.listRows(ALICE_ID, s.ws, s.ds, {});
      const body = Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from('Name,Notes,Qty,Extra\r\n"A, B","line ""q""\nnext",12.5,ignored\r\n', 'utf8'),
      ]);
      const res = await postCsv(s.base, s.csvPath, body, ALICE, contentType);
      expect(res.status).toBe(201);
      expect(res.json).toEqual({
        created: 1,
        failed: 0,
        skippedColumns: ['Extra'],
        failures: [],
        warnings: [],
      });
      const after = await s.store.listRows(ALICE_ID, s.ws, s.ds, {
        sort: { prop: 'Name', order: 'desc' },
      });
      expect(after.rows.length).toBe(before.rows.length + 1);
    }
    const values = await rowValuesOf(s.store, ALICE_ID, s.ws, s.ds);
    const imported = values.find((v) => v['Notes'] === 'line "q"\nnext');
    expect(imported).toEqual({ Name: 'A, B', Notes: 'line "q"\nnext', Qty: 12.5 });
  });

  it('rejects unsupported media types with 415 and leaves zero rows created', async () => {
    const s = await serveRows();
    for (const ct of ['application/json', 'text/plain', 'text/csv; charset=latin1']) {
      const res = await postCsv(s.base, s.csvPath, 'Name\nA\n', ALICE, ct);
      expect(res.status).toBe(415);
      expect(res.json).toMatchObject({ error: { code: 'unsupported_media_type' } });
    }
    const missing = await rawHttp(s.base, s.csvPath, { authorization: ALICE }, [
      Buffer.from('Name\nA\n'),
    ]);
    expect(missing.status).toBe(415);
    expect(JSON.parse(missing.text)).toMatchObject({ error: { code: 'unsupported_media_type' } });
    expect(await rowValuesOf(s.store, ALICE_ID, s.ws, s.ds)).toHaveLength(0);
  });

  it('enforces the 5 MiB byte limit exactly and for chunked bodies without buffering over limit', async () => {
    const s = await serveRows();
    const prefix = Buffer.from('Name,Pad\r\nA,"');
    const suffix = Buffer.from('"\r\n');
    const fill = CSV_IMPORT_MAX_BYTES - prefix.length - suffix.length;
    const exact = Buffer.concat([prefix, Buffer.alloc(fill, 0x61), suffix]);
    expect(exact.length).toBe(CSV_IMPORT_MAX_BYTES);
    const atLimit = await postCsv(s.base, s.csvPath, exact);
    expect(atLimit.status).toBe(201);
    expect(atLimit.json).toMatchObject({ created: 1, failed: 0, skippedColumns: ['Pad'] });

    const over = Buffer.concat([exact, Buffer.from(' ')]);
    const overRes = await postCsv(s.base, s.csvPath, over);
    expect(overRes.status).toBe(413);
    expect(overRes.json).toMatchObject({ error: { code: 'payload_too_large' } });

    const chunks = Array.from({ length: 7 }, () => Buffer.alloc(1024 * 1024, 0x62));
    const chunked = await rawHttp(
      s.base,
      s.csvPath,
      { authorization: ALICE, 'content-type': 'text/csv' },
      chunks,
    );
    expect(chunked.status).toBe(413);
    expect(JSON.parse(chunked.text)).toMatchObject({ error: { code: 'payload_too_large' } });

    const rows = await rowValuesOf(s.store, ALICE_ID, s.ws, s.ds);
    expect(rows).toHaveLength(1);
  });

  it('enforces at most 10,000 data rows per request with 413 above the limit', async () => {
    const s = await serveRows();
    const header = 'Name,Qty\n';
    const tenK =
      header +
      Array.from({ length: CSV_IMPORT_MAX_ROWS }, (_, i) => `R${i},${i}`).join('\n') +
      '\n';
    const ok = await postCsv(s.base, s.csvPath, tenK);
    expect(ok.status).toBe(201);
    expect(ok.json).toMatchObject({ created: 10_000, failed: 0, failures: [] });
    const countAfter = (await rowValuesOf(s.store, ALICE_ID, s.ws, s.ds)).length;
    expect(countAfter).toBe(10_000);

    const tooMany =
      header +
      Array.from({ length: CSV_IMPORT_MAX_ROWS + 1 }, (_, i) => `X${i},${i}`).join('\n') +
      '\n';
    const rejected = await postCsv(s.base, s.csvPath, tooMany);
    expect(rejected.status).toBe(413);
    expect(rejected.json).toMatchObject({ error: { code: 'too_many_rows' } });
    expect((await rowValuesOf(s.store, ALICE_ID, s.ws, s.ds)).length).toBe(countAfter);
  });

  it('rejects a huge single-record CSV with 413 too_many_fields without inserting', async () => {
    const s = await serveRows();
    const huge = 'Name,' + 'a,'.repeat(500_000) + 'a\n';
    const started = Date.now();
    const res = await postCsv(s.base, s.csvPath, huge);
    expect(res.status).toBe(413);
    expect(res.json).toMatchObject({ error: { code: 'too_many_fields' } });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(await rowValuesOf(s.store, ALICE_ID, s.ws, s.ds)).toHaveLength(0);
  });

  it('supports partial failure, failure cap, header-only CSV, and consistent status choice', async () => {
    const s = await serveRows();
    const partial = await postCsv(
      s.base,
      s.csvPath,
      'Name,Qty,Done,Tags\r\nGood,1,yes,"a, b"\r\nBad1,abc,true,a\r\nBad2,2,maybe,a\r\nAlsoGood,2,FALSE,a\r\n',
    );
    expect(partial.status).toBe(201);
    expect(partial.json).toMatchObject({ created: 2, failed: 2, skippedColumns: [] });
    const pBody = partial.json as {
      failures: { row: number; reason: string }[];
      warnings: string[];
    };
    expect(pBody.failures.map((f) => f.row)).toEqual([2, 3]);
    expect(pBody.warnings).toEqual([]);
    expect(await rowValuesOf(s.store, ALICE_ID, s.ws, s.ds)).toHaveLength(2);

    const allBad = await postCsv(s.base, s.csvPath, 'Name,Qty\nOnlyBad,nope\n');
    expect(allBad.status).toBe(200);
    expect(allBad.json).toMatchObject({ created: 0, failed: 1 });

    const headerOnly = await postCsv(s.base, s.csvPath, 'Name,Qty\r\n');
    expect(headerOnly.status).toBe(200);
    expect(headerOnly.json).toEqual({
      created: 0,
      failed: 0,
      skippedColumns: [],
      failures: [],
      warnings: [],
    });
    const headerOnlyTrailingBlanks = await postCsv(s.base, s.csvPath, 'Name,Qty\r\n\r\n\n');
    expect(headerOnlyTrailingBlanks.status).toBe(200);
    expect(headerOnlyTrailingBlanks.json).toMatchObject({ created: 0, failed: 0 });

    const emptyBody = await postCsv(s.base, s.csvPath, '');
    expect(emptyBody.status).toBe(400);
    expect(emptyBody.json).toMatchObject({ error: { code: 'invalid_csv', line: 1 } });
  });

  it('imports atomically with zero writes on any invalid row including new select options', async () => {
    const s = await serveRows();
    const beforeOptions = s.store.snapshot().properties.find((p) => p.name === 'Tag');
    const badBatch = await postCsv(
      s.base,
      `${s.csvPath}?atomic=true`,
      'Name,Qty,Tag,Extra\nFirst,1,BrandNewTag,x\nSecond,notnum,OtherTag,y\n',
    );
    expect(badBatch.status).toBe(400);
    const body = badBatch.json as {
      created: number;
      failed: number;
      skippedColumns: string[];
      failures: { row: number; reason: string }[];
      warnings: string[];
      error: { code: string };
    };
    expect(body.created).toBe(0);
    expect(body.failed).toBe(1);
    expect(body.failures.map((f) => f.row)).toEqual([2]);
    expect(body['skippedColumns']).toEqual(['Extra']);
    expect(body.warnings).toEqual([]);
    expect(body.error.code).toBe('invalid_csv_rows');
    expect(await rowValuesOf(s.store, ALICE_ID, s.ws, s.ds)).toHaveLength(0);
    expect(s.store.snapshot().properties.find((p) => p.name === 'Tag')).toEqual(beforeOptions);

    const allGood = await postCsv(
      s.base,
      `${s.csvPath}?atomic=true`,
      'Name,Qty,Tag\nFirst,1,BrandNewTag\nSecond,2,OtherTag\n',
    );
    expect(allGood.status).toBe(201);
    expect(allGood.json).toMatchObject({ created: 2, failed: 0 });
    expect(await rowValuesOf(s.store, ALICE_ID, s.ws, s.ds)).toHaveLength(2);

    const badFlag = await postCsv(s.base, `${s.csvPath}?atomic=1`, 'Name\nZ\n');
    expect(badFlag.status).toBe(400);
    expect(badFlag.json).toMatchObject({ error: { code: 'invalid_query' } });
  });

  it('returns 400 with line numbers on malformed CSV and inserts nothing', async () => {
    const s = await serveRows();
    const malformed: { csv: string; line: number }[] = [
      { csv: 'Name,Qty\nGood,1\nBad"quote,2\n', line: 3 },
      { csv: 'Name,Qty\n"Alpha" ,2\n', line: 2 },
      { csv: 'Name,Qty\n"Never closes\nnext line', line: 2 },
    ];
    for (const item of malformed) {
      const res = await postCsv(s.base, s.csvPath, item.csv);
      expect(res.status).toBe(400);
      expect(res.json).toMatchObject({ error: { code: 'invalid_csv', line: item.line } });
      expect((res.json as { error: { message: string } }).error.message).toContain(
        `line ${item.line}`,
      );
    }
    expect(await rowValuesOf(s.store, ALICE_ID, s.ws, s.ds)).toHaveLength(0);
  });

  it('preserves interior blank lines as empty-field records without shifting failure rows', async () => {
    const s = await serveRows();
    const res = await postCsv(s.base, s.csvPath, 'Name,Qty\n\nBad,abc\n');
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({ created: 1, failed: 1 });
    expect((res.json as { failures: { row: number }[] }).failures.map((f) => f.row)).toEqual([2]);
    expect(await rowValuesOf(s.store, ALICE_ID, s.ws, s.ds)).toEqual([{}]);
  });

  it('fills Row N titles with one warning when no title column maps and applies titleColumn when asked', async () => {
    const s = await serveRows();
    const res = await postCsv(s.base, s.csvPath, 'Qty,Unknown\n10,a\nnotnum,b\n20,c\n');
    expect(res.status).toBe(201);
    const body = res.json as {
      created: number;
      failed: number;
      skippedColumns: string[];
      warnings: string[];
      failures: { row: number; reason: string }[];
    };
    expect(body.created).toBe(2);
    expect(body.failed).toBe(1);
    expect(body['skippedColumns']).toEqual(['Unknown']);
    expect(body.warnings).toHaveLength(1);
    expect(body.failures[0]?.row).toBe(2);
    const values = await rowValuesOf(s.store, ALICE_ID, s.ws, s.ds);
    expect(values.map((v) => v['Name']).sort()).toEqual(['Row 1', 'Row 3']);

    const explicit = await postCsv(
      s.base,
      `${s.csvPath}?titleColumn=${encodeURIComponent('Custom Header')}`,
      'Custom Header,Qty\nFirst title,1\n',
    );
    expect(explicit.status).toBe(201);
    expect(explicit.json).toMatchObject({
      created: 1,
      failed: 0,
      skippedColumns: [],
    });
    expect(explicit.json).toMatchObject({ warnings: [] });
    const after = await rowValuesOf(s.store, ALICE_ID, s.ws, s.ds);
    expect(after.some((v) => v['Name'] === 'First title')).toBe(true);
  });

  it('gives exact POST row creation status and body on access denial without column leaks', async () => {
    const s = await serveRows();
    const denyCsv = 'SecretColumn,Mystery\n12,abc\nSecretTitle,should-not-leak\n';
    const postRow = (path: string, token: string) =>
      fetch(s.base + path, {
        method: 'POST',
        headers: { authorization: token, 'content-type': 'application/json' },
        body: JSON.stringify({ values: { SecretTitle: 'x' } }),
      });

    const secretRoot = `/v1/workspaces/${s.ws}/data-sources/${s.secretDb.dataSourceId}`;
    const missingRoot = `/v1/workspaces/${s.ws}/data-sources/${randomUUID()}`;

    await s.store.putDatabaseGrant(ALICE_ID, s.ws, s.secretDb.id, BOB_ID, 'read');
    const deniedRead = await postCsv(s.base, secretRoot + '/rows.csv', denyCsv, BOB);
    const rowRead = await postRow(secretRoot + '/rows', BOB);
    expect(rowRead.status).toBe(403);
    expect(deniedRead.status).toBe(403);
    expect(deniedRead.text).toBe(await rowRead.text());
    expect(deniedRead.text).not.toContain('SecretColumn');
    expect(deniedRead.text).not.toContain('SecretTitle');
    expect(deniedRead.text).not.toContain('Mystery');

    await s.store.putDatabaseGrant(ALICE_ID, s.ws, s.secretDb.id, BOB_ID, 'none');
    const deniedNone = await postCsv(s.base, secretRoot + '/rows.csv', denyCsv, BOB);
    const rowNone = await postRow(secretRoot + '/rows', BOB);
    expect(deniedNone.status).toBe(404);
    expect(deniedNone.text).toBe(await rowNone.text());
    expect(deniedNone.text).not.toContain('SecretColumn');

    await s.store.putDatabaseGrant(ALICE_ID, s.ws, s.secretDb.id, BOB_ID, 'comment');
    const deniedComment = await postCsv(s.base, secretRoot + '/rows.csv', denyCsv, BOB);
    const rowComment = await postRow(secretRoot + '/rows', BOB);
    expect(deniedComment.text).toBe(await rowComment.text());

    const malformedDenied = await postCsv(s.base, secretRoot + '/rows.csv', 'a"b\n', BOB);
    expect(malformedDenied.status).toBe(403);
    expect(malformedDenied.text).toBe('{"error":"forbidden"}');

    const cases: [string, string, number][] = [
      [s.csvPath, CAROL, 404],
      [secretRoot + '/rows.csv', CAROL, 404],
      [missingRoot + '/rows.csv', ALICE, 404],
      [`/v1/workspaces/${s.otherWs}/data-sources/${s.ds}/rows.csv`, ALICE, 404],
      [
        `/v1/workspaces/${randomUUID()}/data-sources/${s.otherDb.dataSourceId}/rows.csv`,
        ALICE,
        404,
      ],
      [`/v1/workspaces/not-uuid/data-sources/${s.ds}/rows.csv`, ALICE, 400],
      [`/v1/workspaces/${s.ws}/data-sources/not-uuid/rows.csv`, ALICE, 400],
    ];
    for (const [csvPath, token, status] of cases) {
      const rowPath = csvPath.replace(/\/rows\.csv$/, '/rows');
      const csvRes = await postCsv(s.base, csvPath, denyCsv, token);
      const rowRes = await postRow(rowPath, token);
      expect(csvRes.status).toBe(status);
      expect(csvRes.status).toBe(rowRes.status);
      expect(csvRes.text).toBe(await rowRes.text());
      expect(csvRes.text).not.toContain('SecretColumn');
    }

    await s.store.putDatabaseGrant(ALICE_ID, s.ws, s.secretDb.id, BOB_ID, 'edit');
    const allowedEdit = await postCsv(
      s.base,
      secretRoot + '/rows.csv',
      'SecretTitle,SecretColumn\nCanEdit,5\n',
      BOB,
    );
    expect(allowedEdit.status).toBe(201);
    expect(allowedEdit.json).toMatchObject({ created: 1, failed: 0 });

    const noToken = await postCsv(s.base, s.csvPath, 'Name\nA\n', null);
    expect(noToken.status).toBe(401);
  });

  it('handles Allow, 405, CORS preflight, custom store fallback, and non-shadowing routes', async () => {
    const origin = 'https://app.example.test';
    const s = await serveRows({ corsOrigin: origin });
    for (const method of ['PUT', 'DELETE', 'PATCH']) {
      const res = await fetch(s.base + s.csvPath, {
        method,
        headers: { authorization: ALICE, 'content-type': 'text/csv' },
        body: 'Name\nA\n',
      });
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('GET, POST');
    }
    const preflight = await fetch(s.base + s.csvPath, {
      method: 'OPTIONS',
      headers: {
        origin,
        'access-control-request-method': 'POST',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-methods')).toBe('GET, POST');

    const bulk = await fetch(s.base + s.root + '/bulk-rows', {
      method: 'POST',
      headers: { authorization: ALICE, 'content-type': 'application/json' },
      body: JSON.stringify({ items: [{ values: { Name: 'Bulk' } }] }),
    });
    expect(bulk.status).toBe(201);
    const getCsv = await fetch(s.base + s.csvPath, { headers: { authorization: ALICE } });
    expect(getCsv.status).toBe(200);
    expect(getCsv.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(await getCsv.text()).toContain('Bulk');

    const legacy = await serveRows({ omitImport: true });
    const res = await postCsv(legacy.base, legacy.csvPath, 'Name\nA\n');
    expect(res.status).toBe(404);
    expect(res.json).toMatchObject({ error: { code: 'data_source_not_found' } });
  });

  it('round-trips exported values for all supported column types including multiline and multi-select', async () => {
    const s = await serveRows();
    const sourceDb = await s.store.createDatabase(ALICE_ID, s.ws, {
      title: 'Round Source',
      properties: PROPS,
    });
    const targetDb = await s.store.createDatabase(ALICE_ID, s.ws, {
      title: 'Round Target',
      properties: PROPS,
    });
    const formulaDb = await s.store.createDatabase(ALICE_ID, s.ws, {
      title: 'Round Formula Escape',
      properties: PROPS,
    });
    const formulaTarget = await s.store.createDatabase(ALICE_ID, s.ws, {
      title: 'Round Formula Escape Target',
      properties: PROPS,
    });
    const fixture = [
      {
        Name: 'Alpha "one", two',
        Notes: 'line1\nline2\r\nline3 "q"',
        Qty: 12.5,
        Done: true,
        Tag: 'Normal',
        Tags: ['red', 'blue'],
        Stage: 'Doing',
        Due: '2026-03-01',
        Link: 'https://example.com/a?x=1&y=2',
        Mail: 'a@example.com',
        Tel: '0812 3456 7890',
      },
      {
        Name: 'Kopi Susu ☕',
        Notes: '  keep outer spaces  ',
        Qty: -3.5,
        Done: false,
        Tag: 'Urgent',
        Tags: ['x, y', 'z'],
        Stage: 'Todo',
        Due: '2026-12-31',
        Link: 'https://example.com/b',
        Mail: 'b@example.co.id',
        Tel: '0812 0000 1111',
      },
      {
        Name: '=A1',
        Notes: '',
        Qty: 0,
        Done: false,
        Tag: '=Urgent',
        Tags: [],
        Stage: '=Todo',
        Due: '2026-03-01',
        Link: 'https://example.com/formula',
        Mail: 'formula@example.com',
        Tel: '+62 812 3456 7890',
      },
      { Name: 'Omitted props', Qty: 1 },
      {
        Name: 'Marker props',
        Notes: CSV_ABSENT_MARKER,
        Tag: CSV_ABSENT_MARKER,
        Tags: [CSV_ABSENT_MARKER],
        Stage: CSV_ABSENT_MARKER,
      },
      {
        Name: "'=A1",
        Notes: "'=SUM(A1)",
        Qty: 2,
        Done: true,
        Tag: "'=Urgent",
        Tags: ["'=red", "'plain"],
        Stage: "'=Todo",
        Due: '2026-03-01',
        Link: 'https://example.com/literal',
        Mail: 'literal@example.com',
        Tel: '0812 3456 7890',
      },
    ];
    for (const values of fixture) {
      await s.store.addRow(ALICE_ID, s.ws, sourceDb.dataSourceId, values);
      await s.store.addRow(ALICE_ID, s.ws, formulaDb.dataSourceId, {
        ...values,
        Notes: '=SUM(A1)\nsecond',
        Tag: '=Urgent',
      });
      await s.store.addRow(ALICE_ID, s.ws, formulaDb.dataSourceId, {
        ...values,
        Name: values.Name + ' Plus',
        Notes: '+leading plus',
        Tel: '+62 812 3456 7890',
      });
    }

    const exportGet = async (ds: string, suffix = '') => {
      const res = await fetch(
        `${s.base}/v1/workspaces/${s.ws}/data-sources/${ds}/rows.csv${suffix}`,
        { headers: { authorization: ALICE } },
      );
      expect(res.status).toBe(200);
      return res.text();
    };
    const round = async (src: string, dst: string, exportSuffix = '', expectedCount = 2) => {
      const csvText = await exportGet(src, exportSuffix);
      const imported = await postCsv(
        s.base,
        `/v1/workspaces/${s.ws}/data-sources/${dst}/rows.csv`,
        csvText,
        ALICE,
        'text/csv; charset=utf-8',
      );
      expect(imported.status).toBe(201);
      expect(imported.json).toMatchObject({
        created: expectedCount,
        failed: 0,
        skippedColumns: [],
        warnings: [],
      });
      const [srcValues, dstValues] = await Promise.all([
        rowValuesOf(s.store, ALICE_ID, s.ws, src),
        rowValuesOf(s.store, ALICE_ID, s.ws, dst),
      ]);
      const sortByTitle = (list: Record<string, unknown>[]) =>
        list.slice().sort((a, b) => String(a['Name']).localeCompare(String(b['Name'])));
      expect(sortByTitle(dstValues)).toEqual(sortByTitle(srcValues));
    };

    await round(sourceDb.dataSourceId, targetDb.dataSourceId, '', 6);
    await round(formulaDb.dataSourceId, formulaTarget.dataSourceId, '', 12);
  });
});

describe('Postgres CSV import seam with fake pool', () => {
  const PROPS_ROWS = [
    { name: 'Name', type: 'title', position: 0 },
    { name: 'Qty', type: 'number', position: 1 },
  ];

  function fakePg(access: string) {
    const ws = randomUUID();
    const ds = randomUUID();
    const statements: string[] = [];
    const client = {
      query: async (sql: string, params: unknown[] = []) => {
        statements.push(sql);
        if (sql === MEMBERSHIP_SQL) return { rows: [{ ok: 1 }] };
        if (sql === DATA_SOURCE_ID_SQL) {
          return access === 'missing' ? { rows: [] } : { rows: [{ id: ds, access_level: access }] };
        }
        if (sql === DATA_SOURCE_PROPERTIES_SQL)
          return { rows: PROPS_ROWS.map(({ name, type }) => ({ name, type })) };
        if (sql === LIST_DATA_SOURCE_PROPERTIES_SQL) return { rows: PROPS_ROWS };
        if (sql === INSERT_ROW_PAGE_SQL) return { rows: [{ id: randomUUID() }] };
        if (sql.startsWith(INSERT_DATABASE_ROW_SQL)) {
          return {
            rows: [
              { id: randomUUID(), page_id: randomUUID(), values: JSON.parse(String(params[3])) },
            ],
          };
        }
        return { rows: [] };
      },
      release: () => undefined,
    };
    const pool = { connect: async () => client } as unknown as Pool;
    return { store: createPostgresDatabaseRowsStore({ pool }), ws, ds, statements };
  }

  function runImport(
    store: DatabaseRowsStore,
    ws: string,
    ds: string,
    csv: string,
    atomic: boolean,
  ) {
    const fn = store.importCsvRows;
    if (!fn) throw new Error('importCsvRows missing');
    return fn.call(store, ALICE_ID, ws, ds, csv, { atomic });
  }

  it('denies access before reading property names or inserting and runs inside RLS transaction', async () => {
    for (const [level, code] of [
      ['read', 'forbidden'],
      ['none', 'data_source_not_found'],
      ['missing', 'data_source_not_found'],
    ] as const) {
      const f = fakePg(level);
      await expect(
        runImport(f.store, f.ws, f.ds, 'SecretCol\nBad"quote\n', false),
      ).rejects.toMatchObject({ code });
      expect(f.statements).not.toContain(LIST_DATA_SOURCE_PROPERTIES_SQL);
      expect(f.statements.some((s) => s.startsWith('INSERT'))).toBe(false);
      expect(f.statements).toContain('ROLLBACK');
      expect(f.statements).not.toContain('COMMIT');
    }
    const ok = fakePg('manage');
    const result = await runImport(ok.store, ok.ws, ok.ds, 'Name,Qty\nA,1\nB,bad\nC,3\n', false);
    expect(result).toEqual({
      created: 2,
      failed: 1,
      skippedColumns: [],
      failures: [{ row: 2, reason: 'Invalid number in column "Qty"' }],
      warnings: [],
    });
    expect(ok.statements.filter((s) => s.startsWith('INSERT INTO pages'))).toHaveLength(2);
    expect(ok.statements.filter((s) => s.startsWith('INSERT INTO rows'))).toHaveLength(2);
    expect(ok.statements).toContain('COMMIT');
  });

  it('writes zero rows in one transaction when atomic import has failures', async () => {
    const f = fakePg('edit');
    const result = await runImport(f.store, f.ws, f.ds, 'Name,Qty\nA,1\nB,bad\n', true);
    expect(result).toMatchObject({ created: 0, failed: 1 });
    expect(f.statements.some((s) => s.startsWith('INSERT'))).toBe(false);
    expect(f.statements.filter((s) => s === 'BEGIN')).toHaveLength(1);
  });
});
