import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { loadMigrations } from '../src/index';

interface ParsedColumn {
  readonly name: string;
  readonly type: string;
  readonly notNull: boolean;
  readonly defaultExpr: string | null;
}

interface ParsedForeignKey {
  readonly name: string | null;
  readonly localColumns: readonly string[];
  readonly targetTable: string;
  readonly targetColumns: readonly string[];
  readonly onDelete: string | null;
}

interface ParsedTable {
  readonly name: string;
  readonly columns: Map<string, ParsedColumn>;
  readonly primaryKey: readonly string[];
  readonly uniques: readonly string[][];
  readonly inlinePrimaryKeys: readonly string[];
  readonly foreignKeys: readonly ParsedForeignKey[];
}

interface ParsedPolicy {
  readonly name: string;
  readonly table: string;
  readonly command: string;
  readonly using: string;
  readonly withCheck: string | null;
}

interface ParsedGrant {
  readonly kind: 'table' | 'sequence';
  readonly target: string;
  readonly privileges: readonly string[];
  readonly role: string;
}

interface ParsedDocSchema {
  readonly tables: Map<string, ParsedTable>;
  readonly policies: readonly ParsedPolicy[];
  readonly rlsEnabled: Map<string, number>;
  readonly rlsForced: Map<string, number>;
  readonly grants: readonly ParsedGrant[];
  readonly drops: readonly string[];
  readonly statementCount: number;
}

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;
const ALLOWED_TYPES = new Set(['uuid', 'bigserial', 'bytea', 'timestamptz', 'text', 'bigint']);
const ALLOWED_PRIVILEGES = new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'USAGE']);
const CRUD_PRIVILEGES = ['DELETE', 'INSERT', 'SELECT', 'UPDATE'];
const NEW_TABLES = ['doc_updates', 'page_snapshots'];
const TENANT_PREDICATE =
  "workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid";

function splitStatements(sql: string): string[] {
  if (sql.includes('/*') || sql.includes('*/') || sql.includes('--') || sql.includes('$')) {
    throw new Error('Comments and dollar quoting are not allowed in 0002 migrations');
  }
  const parts: string[] = [];
  let current = '';
  let inQuote = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i] ?? '';
    if (ch === "'") {
      if (inQuote && sql[i + 1] === "'") {
        current += "''";
        i++;
        continue;
      }
      inQuote = !inQuote;
      current += ch;
      continue;
    }
    if (ch === ';' && !inQuote) {
      if (current.trim() !== '') parts.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (inQuote) throw new Error('Unterminated quote while splitting statements');
  if (current.trim() !== '') parts.push(current.trim());
  return parts;
}

function splitTopLevelCommas(text: string): string[] {
  const items: string[] = [];
  let current = '';
  let depth = 0;
  let inQuote = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? '';
    if (ch === "'") {
      if (inQuote && text[i + 1] === "'") {
        current += "''";
        i++;
        continue;
      }
      inQuote = !inQuote;
      current += ch;
      continue;
    }
    if (!inQuote) {
      if (ch === '(') depth++;
      if (ch === ')') {
        depth--;
        if (depth < 0) throw new Error('Unbalanced parentheses');
      }
      if (ch === ',' && depth === 0) {
        items.push(current.trim());
        current = '';
        continue;
      }
    }
    current += ch;
  }
  if (inQuote || depth !== 0) throw new Error('Unbalanced table body');
  if (current.trim() !== '') items.push(current.trim());
  return items;
}

function extractParenGroup(text: string, openIndex: number): { inner: string; end: number } {
  if (text[openIndex] !== '(') throw new Error(`Expected ( at offset ${openIndex}`);
  let depth = 0;
  let inQuote = false;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i] ?? '';
    if (ch === "'") {
      if (inQuote && text[i + 1] === "'") {
        i++;
        continue;
      }
      inQuote = !inQuote;
      continue;
    }
    if (!inQuote) {
      if (ch === '(') depth++;
      if (ch === ')') {
        depth--;
        if (depth === 0) return { inner: text.slice(openIndex + 1, i), end: i + 1 };
      }
    }
  }
  throw new Error('Unbalanced parentheses in group');
}

function parseIdentifierList(inner: string): string[] {
  return splitTopLevelCommas(inner).map((part) => {
    if (!IDENTIFIER.test(part)) throw new Error(`Invalid column identifier: ${part}`);
    return part;
  });
}

function normalizeSqlExpression(expr: string): string {
  return expr.replace(/\s+/g, ' ').trim();
}

function sortedValues(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return sameList(sortedValues(a), sortedValues(b));
}

function parseTableStatement(statement: string): ParsedTable {
  if (statement.startsWith('CREATE TABLE IF NOT EXISTS ')) {
    throw new Error('IF NOT EXISTS is forbidden on 0002 domain tables');
  }
  const header = /^CREATE TABLE ([a-z_][a-z0-9_]*)\s*/.exec(statement);
  if (!header || header[1] === undefined) throw new Error(`Bad CREATE TABLE: ${statement}`);
  const tableName = header[1];
  const openIndex = statement.indexOf('(', header[0].length - 1);
  const group = extractParenGroup(statement, openIndex);
  if (statement.slice(group.end).trim() !== '') {
    throw new Error(`Trailing tokens after CREATE TABLE ${tableName}`);
  }

  const columns = new Map<string, ParsedColumn>();
  const constraintNames = new Set<string>();
  const uniques: string[][] = [];
  const foreignKeys: ParsedForeignKey[] = [];
  const tablePks: string[][] = [];
  const inlinePrimaryKeys: string[] = [];

  for (const item of splitTopLevelCommas(group.inner)) {
    const constraintMatch = /^CONSTRAINT ([a-z_][a-z0-9_]*)\s+/.exec(item);
    const constraintName = constraintMatch ? (constraintMatch[1] ?? null) : null;
    const body = constraintMatch ? item.slice(constraintMatch[0].length) : item;
    if (constraintName !== null) {
      if (constraintNames.has(constraintName))
        throw new Error(`Duplicate constraint ${constraintName}`);
      constraintNames.add(constraintName);
    }

    if (body.startsWith('PRIMARY KEY')) {
      const pk = extractParenGroup(body, body.indexOf('('));
      if (body.slice(pk.end).trim() !== '') throw new Error('Trailing tokens after PRIMARY KEY');
      tablePks.push(parseIdentifierList(pk.inner));
      continue;
    }
    if (body.startsWith('UNIQUE')) {
      const uq = extractParenGroup(body, body.indexOf('('));
      if (body.slice(uq.end).trim() !== '') throw new Error('Trailing tokens after UNIQUE');
      uniques.push(parseIdentifierList(uq.inner));
      continue;
    }
    if (body.startsWith('FOREIGN KEY')) {
      const localGroup = extractParenGroup(body, body.indexOf('('));
      let pos = localGroup.end;
      while (body[pos] === ' ') pos++;
      const refMatch = /^REFERENCES ([a-z_][a-z0-9_]*)\s*/.exec(body.slice(pos));
      if (!refMatch || refMatch[1] === undefined) throw new Error(`Bad REFERENCES in ${item}`);
      const targetTable = refMatch[1];
      const targetGroup = extractParenGroup(body, body.indexOf('(', pos + refMatch[0].length));
      const actionMatch = /^ON DELETE (CASCADE|RESTRICT|SET NULL|SET DEFAULT|NO ACTION)$/.exec(
        body.slice(targetGroup.end).trim(),
      );
      if (!actionMatch || actionMatch[1] === undefined) {
        throw new Error(`FK ${item} must specify exact ON DELETE action`);
      }
      foreignKeys.push({
        name: constraintName,
        localColumns: parseIdentifierList(localGroup.inner),
        targetTable,
        targetColumns: parseIdentifierList(targetGroup.inner),
        onDelete: actionMatch[1],
      });
      continue;
    }
    if (body.startsWith('CHECK')) throw new Error(`Unexpected CHECK constraint: ${item}`);

    const colMatch = /^([a-z_][a-z0-9_]*)\s+([a-z0-9_]+)([\s\S]*)$/.exec(item);
    if (!colMatch || colMatch[1] === undefined || colMatch[2] === undefined) {
      throw new Error(`Unrecognized table body item: ${item}`);
    }
    const name = colMatch[1];
    const type = colMatch[2];
    const rest = colMatch[3] ?? '';
    if (columns.has(name)) throw new Error(`Duplicate column ${name} on ${tableName}`);
    if (!ALLOWED_TYPES.has(type)) throw new Error(`Disallowed column type ${type}`);
    if (/\bREFERENCES\b|\bCHECK\s*\(|\bnextval\b/i.test(rest)) {
      throw new Error(`Forbidden inline clause on column ${item}`);
    }
    if (/\bPRIMARY KEY\b/.test(rest)) inlinePrimaryKeys.push(name);
    if (/\bUNIQUE\b/.test(rest)) uniques.push([name]);
    const defaultMatch = /\bDEFAULT\s+([\s\S]+)$/.exec(rest);
    const defaultExpr = defaultMatch?.[1] ? normalizeSqlExpression(defaultMatch[1]) : null;
    columns.set(name, { name, type, notNull: /\bNOT NULL\b/.test(rest), defaultExpr });
  }

  if (tablePks.length > 1 || (tablePks.length === 1 && inlinePrimaryKeys.length > 0)) {
    throw new Error(`Multiple primary keys on ${tableName}`);
  }
  return {
    name: tableName,
    columns,
    primaryKey: tablePks[0] ?? inlinePrimaryKeys,
    uniques,
    inlinePrimaryKeys,
    foreignKeys,
  };
}

function parsePolicyStatement(statement: string): ParsedPolicy {
  const prefix =
    /^CREATE POLICY ([a-z_][a-z0-9_]*) ON ([a-z_][a-z0-9_]*) FOR ([A-Z]+) USING\s*/.exec(statement);
  if (!prefix || !prefix[1] || !prefix[2] || !prefix[3]) {
    throw new Error(`Bad CREATE POLICY: ${statement}`);
  }
  let pos = prefix[0].length;
  const usingGroup = extractParenGroup(statement, pos);
  pos = usingGroup.end;
  while (statement[pos] === ' ') pos++;
  let withCheck: string | null = null;
  if (statement.startsWith('WITH CHECK', pos)) {
    pos += 'WITH CHECK'.length;
    while (statement[pos] === ' ') pos++;
    const checkGroup = extractParenGroup(statement, pos);
    withCheck = checkGroup.inner;
    pos = checkGroup.end;
  }
  if (statement.slice(pos).trim() !== '') throw new Error(`Trailing policy tokens: ${statement}`);
  return {
    name: prefix[1],
    table: prefix[2],
    command: prefix[3],
    using: usingGroup.inner,
    withCheck,
  };
}

function parseGrantStatement(statement: string): ParsedGrant {
  const sequenceMatch =
    /^GRANT ([A-Z, ]+) ON SEQUENCE ([a-z_][a-z0-9_]*) TO ([a-z_][a-z0-9_]*)$/.exec(statement);
  if (sequenceMatch && sequenceMatch[1] && sequenceMatch[2] && sequenceMatch[3]) {
    const privileges = sequenceMatch[1].split(',').map((p) => p.trim());
    for (const privilege of privileges) {
      if (!ALLOWED_PRIVILEGES.has(privilege)) throw new Error(`Unknown privilege ${privilege}`);
    }
    return { kind: 'sequence', target: sequenceMatch[2], privileges, role: sequenceMatch[3] };
  }
  const tableMatch = /^GRANT ([A-Z, ]+) ON ([a-z_][a-z0-9_]*) TO ([a-z_][a-z0-9_]*)$/.exec(
    statement,
  );
  if (!tableMatch || !tableMatch[1] || !tableMatch[2] || !tableMatch[3]) {
    throw new Error(`Bad or unsupported GRANT: ${statement}`);
  }
  const privileges = tableMatch[1].split(',').map((p) => p.trim());
  for (const privilege of privileges) {
    if (!ALLOWED_PRIVILEGES.has(privilege)) throw new Error(`Unknown privilege ${privilege}`);
  }
  return { kind: 'table', target: tableMatch[2], privileges, role: tableMatch[3] };
}

function parseDocSql(sql: string): ParsedDocSchema {
  const tables = new Map<string, ParsedTable>();
  const policies: ParsedPolicy[] = [];
  const rlsEnabled = new Map<string, number>();
  const rlsForced = new Map<string, number>();
  const grants: ParsedGrant[] = [];
  const drops: string[] = [];
  const statements = splitStatements(sql);

  for (const statement of statements) {
    if (statement.startsWith('CREATE TABLE ')) {
      const table = parseTableStatement(statement);
      if (tables.has(table.name)) throw new Error(`Duplicate table ${table.name}`);
      tables.set(table.name, table);
    } else if (statement.startsWith('CREATE POLICY ')) {
      policies.push(parsePolicyStatement(statement));
    } else if (statement.startsWith('ALTER TABLE ')) {
      const match = /^ALTER TABLE ([a-z_][a-z0-9_]*) (ENABLE|FORCE) ROW LEVEL SECURITY$/.exec(
        statement,
      );
      if (!match || !match[1] || !match[2]) throw new Error(`Bad ALTER TABLE: ${statement}`);
      const targetMap = match[2] === 'ENABLE' ? rlsEnabled : rlsForced;
      targetMap.set(match[1], (targetMap.get(match[1]) ?? 0) + 1);
    } else if (statement.startsWith('GRANT ')) {
      grants.push(parseGrantStatement(statement));
    } else if (statement.startsWith('DROP TABLE ')) {
      const match = /^DROP TABLE IF EXISTS ([a-z_][a-z0-9_]*)$/.exec(statement);
      if (!match || !match[1]) throw new Error(`Bad DROP TABLE: ${statement}`);
      drops.push(match[1]);
    } else {
      throw new Error(`Unsupported statement kind: ${statement}`);
    }
  }
  return {
    tables,
    policies,
    rlsEnabled,
    rlsForced,
    grants,
    drops,
    statementCount: statements.length,
  };
}

function assertExactColumns(
  table: ParsedTable,
  expected: ReadonlyArray<readonly [string, string, string | null]>,
): void {
  if (table.columns.size !== expected.length) {
    throw new Error(`Column count mismatch on ${table.name}`);
  }
  if (
    !sameSet(
      [...table.columns.keys()],
      expected.map(([name]) => name),
    )
  ) {
    throw new Error(`Column set mismatch on ${table.name}`);
  }
  for (const [name, type, defaultExpr] of expected) {
    const column = table.columns.get(name);
    if (!column || column.type !== type || !column.notNull || column.defaultExpr !== defaultExpr) {
      throw new Error(`Column invariant failed for ${table.name}.${name}`);
    }
  }
  if (table.uniques.length !== 0 || table.inlinePrimaryKeys.length !== 0) {
    throw new Error(`Unexpected UNIQUE or inline PRIMARY KEY on ${table.name}`);
  }
}

function validateForeignKeys(table: ParsedTable): void {
  if (table.foreignKeys.length !== 2) throw new Error(`FK count mismatch on ${table.name}`);
  const wsFk = table.foreignKeys.find((fk) => fk.name === `${table.name}_workspace_fk`);
  const pageFk = table.foreignKeys.find((fk) => fk.name === `${table.name}_page_fk`);
  if (
    !wsFk ||
    wsFk.targetTable !== 'workspaces' ||
    !sameList(wsFk.localColumns, ['workspace_id']) ||
    !sameList(wsFk.targetColumns, ['id']) ||
    wsFk.onDelete !== 'CASCADE'
  ) {
    throw new Error(`workspace FK invariant failed on ${table.name}`);
  }
  if (
    !pageFk ||
    pageFk.targetTable !== 'pages' ||
    !sameList(pageFk.localColumns, ['workspace_id', 'page_id']) ||
    !sameList(pageFk.targetColumns, ['workspace_id', 'id']) ||
    pageFk.onDelete !== 'CASCADE'
  ) {
    throw new Error(`page FK invariant failed on ${table.name}`);
  }
  for (const fk of table.foreignKeys) {
    for (const col of fk.localColumns) {
      if (!table.columns.has(col))
        throw new Error(`FK local column ${col} missing on ${table.name}`);
    }
  }
}

function validateDocUpdatesMigration(upSql: string, downSql: string): void {
  if (/\bCONCURRENTLY\b/.test(upSql) || /\b(CASCADE|CONCURRENTLY)\b/.test(downSql)) {
    throw new Error('Forbidden keyword in migration');
  }
  const up = parseDocSql(upSql);
  const down = parseDocSql(downSql);

  if (up.tables.size !== 2 || !sameSet([...up.tables.keys()], NEW_TABLES)) {
    throw new Error('Up table set must be exactly doc_updates and page_snapshots');
  }
  if (up.statementCount !== 11 || up.drops.length !== 0) {
    throw new Error('Up must contain only the expected table, RLS, policy, and grant statements');
  }

  const docUpdates = up.tables.get('doc_updates');
  const pageSnapshots = up.tables.get('page_snapshots');
  if (!docUpdates || !pageSnapshots) throw new Error('Missing expected 0002 tables');
  assertExactColumns(docUpdates, [
    ['workspace_id', 'uuid', null],
    ['page_id', 'uuid', null],
    ['seq', 'bigserial', null],
    ['update', 'bytea', null],
    ['created_at', 'timestamptz', 'now()'],
  ]);
  assertExactColumns(pageSnapshots, [
    ['workspace_id', 'uuid', null],
    ['page_id', 'uuid', null],
    ['object_key', 'text', null],
    ['version', 'bigint', null],
    ['sha256', 'text', null],
    ['updated_at', 'timestamptz', 'now()'],
  ]);
  if (
    !sameList(docUpdates.primaryKey, ['workspace_id', 'page_id', 'seq']) ||
    !sameList(pageSnapshots.primaryKey, ['workspace_id', 'page_id'])
  ) {
    throw new Error('Primary key column lists mismatch');
  }
  validateForeignKeys(docUpdates);
  validateForeignKeys(pageSnapshots);

  if (
    up.rlsEnabled.size !== 2 ||
    up.rlsForced.size !== 2 ||
    !sameSet([...up.rlsEnabled.keys()], NEW_TABLES) ||
    !sameSet([...up.rlsForced.keys()], NEW_TABLES) ||
    NEW_TABLES.some((t) => up.rlsEnabled.get(t) !== 1 || up.rlsForced.get(t) !== 1)
  ) {
    throw new Error('Each new table must enable and force RLS exactly once and no other table');
  }

  if (up.policies.length !== 2) throw new Error('Expected exactly two policies');
  for (const tableName of NEW_TABLES) {
    const matches = up.policies.filter((p) => p.table === tableName);
    const policy = matches[0];
    if (
      matches.length !== 1 ||
      !policy ||
      policy.name !== 'tenant_isolation' ||
      policy.command !== 'ALL' ||
      policy.withCheck === null ||
      normalizeSqlExpression(policy.using) !== TENANT_PREDICATE ||
      normalizeSqlExpression(policy.withCheck) !== TENANT_PREDICATE ||
      normalizeSqlExpression(policy.using) !== normalizeSqlExpression(policy.withCheck)
    ) {
      throw new Error(`Policy invariant failed on ${tableName}`);
    }
  }

  const tableGrants = up.grants.filter((g) => g.kind === 'table');
  const seqGrants = up.grants.filter((g) => g.kind === 'sequence');
  if (tableGrants.length !== 2 || seqGrants.length !== 1) throw new Error('Grant count mismatch');
  for (const tableName of NEW_TABLES) {
    const grants = tableGrants.filter((g) => g.target === tableName);
    const grant = grants[0];
    if (
      grants.length !== 1 ||
      !grant ||
      grant.role !== 'notnote_app' ||
      !sameList(sortedValues(grant.privileges), CRUD_PRIVILEGES)
    ) {
      throw new Error(`Table grant invariant failed on ${tableName}`);
    }
  }
  const seqGrant = seqGrants[0];
  if (
    !seqGrant ||
    seqGrant.target !== 'doc_updates_seq_seq' ||
    seqGrant.role !== 'notnote_app' ||
    !sameList(sortedValues(seqGrant.privileges), ['USAGE'])
  ) {
    throw new Error('Sequence USAGE grant invariant failed');
  }

  if (
    down.statementCount !== 2 ||
    !sameList(down.drops, ['page_snapshots', 'doc_updates']) ||
    down.tables.size !== 0 ||
    down.policies.length !== 0 ||
    down.rlsEnabled.size !== 0 ||
    down.rlsForced.size !== 0 ||
    down.grants.length !== 0 ||
    !sameSet(down.drops, [...up.tables.keys()])
  ) {
    throw new Error('down.sql must drop exactly the two new tables and nothing else');
  }
}

function replaceOnceOrThrow(sql: string, needle: string, replacement: string): string {
  const count = sql.split(needle).length - 1;
  if (count !== 1) {
    throw new Error(`Expected 1 occurrence of needle, found ${count}: ${needle}`);
  }
  return sql.replace(needle, replacement);
}

async function read0002Pair(): Promise<{ upSql: string; downSql: string }> {
  return {
    upSql: await readFile(
      new URL('../migrations/0002_doc_updates.up.sql', import.meta.url),
      'utf8',
    ),
    downSql: await readFile(
      new URL('../migrations/0002_doc_updates.down.sql', import.meta.url),
      'utf8',
    ),
  };
}

describe('0002_doc_updates SQL invariants', () => {
  it('loads the 0002 pair after 0001 and matches SQL files on disk', async () => {
    const { upSql, downSql } = await read0002Pair();
    const loaded = await loadMigrations();
    expect(loaded.map((m) => ({ version: m.version, name: m.name }))).toEqual([
      { version: '0001', name: '0001_schema_v0' },
      { version: '0002', name: '0002_doc_updates' },
    ]);
    expect(loaded[1]?.upSql).toBe(upSql);
    expect(loaded[1]?.downSql).toBe(downSql);
    expect(upSql.length).toBeGreaterThan(0);
    expect(downSql.length).toBeGreaterThan(0);
  });

  it('passes validateDocUpdatesMigration on the real 0002 pair with concrete column shapes', async () => {
    const { upSql, downSql } = await read0002Pair();
    expect(() => validateDocUpdatesMigration(upSql, downSql)).not.toThrow();

    const parsed = parseDocSql(upSql);
    expect(parsed.tables.get('doc_updates')?.columns.get('update')?.type).toBe('bytea');
    expect(parsed.tables.get('doc_updates')?.columns.get('seq')?.type).toBe('bigserial');
    expect(parsed.tables.get('doc_updates')?.columns.get('created_at')?.defaultExpr).toBe('now()');
    expect(parsed.tables.get('page_snapshots')?.columns.get('version')?.type).toBe('bigint');
    expect(parsed.tables.get('page_snapshots')?.columns.get('sha256')?.type).toBe('text');
    expect(parsed.tables.get('page_snapshots')?.columns.get('updated_at')?.defaultExpr).toBe(
      'now()',
    );
  });

  it('rejects weakened 0002 fixtures across RLS, policies, FKs, columns, grants, and down drops', async () => {
    const { upSql, downSql } = await read0002Pair();
    const pred = `USING (${TENANT_PREDICATE}) WITH CHECK (${TENANT_PREDICATE})`;
    const rawPred = `USING (workspace_id = current_setting('app.workspace_id', true)::uuid) WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid)`;
    const policyDoc = `CREATE POLICY tenant_isolation ON doc_updates FOR ALL ${pred};`;
    const policySnap = `CREATE POLICY tenant_isolation ON page_snapshots FOR ALL ${pred};`;
    const fkPageSnap =
      'CONSTRAINT page_snapshots_page_fk FOREIGN KEY (workspace_id, page_id) REFERENCES pages (workspace_id, id) ON DELETE CASCADE';
    const grantDoc = 'GRANT SELECT, INSERT, UPDATE, DELETE ON doc_updates TO notnote_app;';

    const mutateUp = (name: string, needle: string, replacement: string) => ({
      name,
      up: replaceOnceOrThrow(upSql, needle, replacement),
      down: downSql,
    });
    const mutateDown = (name: string, needle: string, replacement: string) => ({
      name,
      up: upSql,
      down: replaceOnceOrThrow(downSql, needle, replacement),
    });

    const mutations = [
      mutateUp(
        'doc_updates force RLS removed',
        'ALTER TABLE doc_updates FORCE ROW LEVEL SECURITY;\n',
        '',
      ),
      mutateUp(
        'page_snapshots force RLS removed',
        'ALTER TABLE page_snapshots FORCE ROW LEVEL SECURITY;',
        '',
      ),
      mutateUp(
        'page_snapshots force to enable',
        'ALTER TABLE page_snapshots FORCE ROW LEVEL SECURITY;',
        'ALTER TABLE page_snapshots ENABLE ROW LEVEL SECURITY;',
      ),
      mutateUp(
        'page_snapshots enable removed',
        'ALTER TABLE page_snapshots ENABLE ROW LEVEL SECURITY;\n',
        '',
      ),
      mutateUp(
        'doc_updates policy true',
        policyDoc,
        'CREATE POLICY tenant_isolation ON doc_updates FOR ALL USING (true) WITH CHECK (true);',
      ),
      mutateUp(
        'page_snapshots policy no NULLIF',
        policySnap,
        `CREATE POLICY tenant_isolation ON page_snapshots FOR ALL ${rawPred};`,
      ),
      mutateUp(
        'doc_updates no WITH CHECK',
        policyDoc,
        `CREATE POLICY tenant_isolation ON doc_updates FOR ALL USING (${TENANT_PREDICATE});`,
      ),
      mutateUp(
        'doc_updates FK non-composite',
        'CONSTRAINT doc_updates_page_fk FOREIGN KEY (workspace_id, page_id) REFERENCES pages (workspace_id, id)',
        'CONSTRAINT doc_updates_page_fk FOREIGN KEY (page_id) REFERENCES pages (id)',
      ),
      mutateUp('page_snapshots FK removed', `,\n  ${fkPageSnap}`, ''),
      mutateUp(
        'page FK no CASCADE',
        fkPageSnap,
        fkPageSnap.replace('ON DELETE CASCADE', 'ON DELETE RESTRICT'),
      ),
      mutateUp(
        'workspace FK wrong target',
        'CONSTRAINT page_snapshots_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces (id)',
        'CONSTRAINT page_snapshots_workspace_fk FOREIGN KEY (workspace_id, page_id) REFERENCES pages (workspace_id, id)',
      ),
      mutateUp('update nullable', '  update bytea NOT NULL,', '  update bytea,'),
      mutateUp('update type text', '  update bytea NOT NULL,', '  update text NOT NULL,'),
      mutateUp('seq type uuid', '  seq bigserial NOT NULL,', '  seq uuid NOT NULL,'),
      mutateUp('seq type bigint', '  seq bigserial NOT NULL,', '  seq bigint NOT NULL,'),
      mutateUp(
        'created_at no default',
        '  created_at timestamptz NOT NULL DEFAULT now(),',
        '  created_at timestamptz NOT NULL,',
      ),
      mutateUp(
        'updated_at no default',
        '  updated_at timestamptz NOT NULL DEFAULT now(),',
        '  updated_at timestamptz NOT NULL,',
      ),
      mutateUp('no seq grant', 'GRANT USAGE ON SEQUENCE doc_updates_seq_seq TO notnote_app;\n', ''),
      mutateUp(
        'grant missing INSERT',
        grantDoc,
        'GRANT SELECT, UPDATE, DELETE ON doc_updates TO notnote_app;',
      ),
      mutateUp(
        'grant to postgres',
        'GRANT SELECT, INSERT, UPDATE, DELETE ON page_snapshots TO notnote_app;',
        'GRANT SELECT, INSERT, UPDATE, DELETE ON page_snapshots TO postgres;',
      ),
      mutateUp(
        'PK without workspace',
        'CONSTRAINT doc_updates_pkey PRIMARY KEY (workspace_id, page_id, seq)',
        'CONSTRAINT doc_updates_pkey PRIMARY KEY (page_id, seq)',
      ),
      mutateDown('down missing drop', 'DROP TABLE IF EXISTS page_snapshots;\n', ''),
      mutateDown(
        'down drops ledger',
        'DROP TABLE IF EXISTS doc_updates;',
        'DROP TABLE IF EXISTS doc_updates;\nDROP TABLE IF EXISTS schema_migrations;',
      ),
      mutateDown(
        'down drops pages',
        'DROP TABLE IF EXISTS doc_updates;',
        'DROP TABLE IF EXISTS doc_updates;\nDROP TABLE IF EXISTS pages;',
      ),
      mutateDown(
        'down CASCADE',
        'DROP TABLE IF EXISTS doc_updates;',
        'DROP TABLE IF EXISTS doc_updates CASCADE;',
      ),
      mutateUp(
        'IF NOT EXISTS',
        'CREATE TABLE doc_updates (',
        'CREATE TABLE IF NOT EXISTS doc_updates (',
      ),
      mutateUp('up BEGIN', 'CREATE TABLE doc_updates (', 'BEGIN;\nCREATE TABLE doc_updates ('),
      { name: 'up COMMIT', up: `${upSql}\nCOMMIT;\n`, down: downSql },
    ];

    expect(mutations.length).toBeGreaterThanOrEqual(18);
    for (const mutation of mutations) {
      expect(
        () => validateDocUpdatesMigration(mutation.up, mutation.down),
        mutation.name,
      ).toThrow();
    }
  });

  it('rejects the real 0001 migration pair when fed to the 0002 validator', async () => {
    const loaded = await loadMigrations();
    const m1 = loaded.find((m) => m.version === '0001');
    expect(m1).toBeDefined();
    expect(() => validateDocUpdatesMigration(m1?.upSql ?? '', m1?.downSql ?? '')).toThrow();
  });
});
