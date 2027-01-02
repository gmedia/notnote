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
  readonly action: 'GRANT' | 'REVOKE';
  readonly kind: 'table' | 'sequence';
  readonly target: string;
  readonly privileges: readonly string[];
  readonly columns: readonly string[] | null;
  readonly role: string;
}

interface ParsedTrigger {
  readonly name: string;
  readonly timing: string;
  readonly event: string;
  readonly table: string;
  readonly level: 'ROW' | 'STATEMENT';
  readonly transitionTable: string | null;
  readonly functionName: string;
}

interface ParsedFunction {
  readonly body: string;
  readonly searchPath: string;
}

interface ParsedDocSchema {
  readonly tables: Map<string, ParsedTable>;
  readonly policies: readonly ParsedPolicy[];
  readonly rlsEnabled: Map<string, number>;
  readonly rlsForced: Map<string, number>;
  readonly acl: readonly ParsedGrant[];
  readonly functions: Map<string, ParsedFunction>;
  readonly triggers: readonly ParsedTrigger[];
  readonly drops: readonly string[];
  readonly functionDrops: readonly string[];
  readonly statementCount: number;
}

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;
const ALLOWED_TYPES = new Set(['uuid', 'bytea', 'timestamptz', 'text', 'bigint']);
const ALLOWED_PRIVILEGES = new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'USAGE']);
const CRUD_PRIVILEGES = ['DELETE', 'INSERT', 'SELECT', 'UPDATE'];
const NEW_TABLES = ['doc_updates', 'page_snapshots'];
const SEQ_FUNCTION_NAME = 'assign_doc_update_seq';
const SEQ_TRIGGER_NAME = 'doc_updates_assign_seq';
const SEQ_GUARD_FUNCTION_NAME = 'prevent_doc_update_seq_update';
const SEQ_GUARD_TRIGGER_NAME = 'doc_updates_prevent_seq_update';
const MULTI_ROW_FUNCTION_NAME = 'reject_multi_row_doc_update';
const MULTI_ROW_TRIGGER_NAME = 'doc_updates_reject_multi_row';
const TENANT_PREDICATE =
  "workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid";
const FUNCTION_SEARCH_PATH = 'pg_catalog, public, pg_temp';
const SEQ_FUNCTION_BODY =
  "DECLARE high_water bigint; BEGIN PERFORM pg_advisory_xact_lock(hashtext(NEW.workspace_id::text), hashtext(NEW.page_id::text)); SELECT COALESCE(max(seq), 0) INTO high_water FROM public.doc_updates WHERE workspace_id = NEW.workspace_id AND page_id = NEW.page_id; IF NEW.seq IS NULL THEN NEW.seq := high_water + 1; ELSIF NEW.seq <= high_water THEN RAISE EXCEPTION 'doc_updates.seq % must exceed per-page high-water mark %', NEW.seq, high_water USING ERRCODE = '22000'; END IF; RETURN NEW; END;";
const SEQ_GUARD_FUNCTION_BODY =
  "BEGIN IF NEW.seq IS DISTINCT FROM OLD.seq THEN RAISE EXCEPTION 'doc_updates.seq is immutable' USING ERRCODE = '22000'; END IF; RETURN NEW; END;";
const MULTI_ROW_FUNCTION_BODY =
  "DECLARE row_count bigint; BEGIN SELECT count(*) INTO row_count FROM new_rows; IF row_count > 1 THEN RAISE EXCEPTION 'doc_updates requires single-row INSERT statements, got % rows', row_count USING ERRCODE = '22000'; END IF; RETURN NULL; END;";
const LOCK_CALL =
  'PERFORM pg_advisory_xact_lock(hashtext(NEW.workspace_id::text), hashtext(NEW.page_id::text));';
const SEQ_GRANT_LINE = 'GRANT USAGE ON SEQUENCE doc_updates_seq_seq TO notnote_app;';

function splitStatements(sql: string): string[] {
  if (sql.includes('/*') || sql.includes('*/') || sql.includes('--')) {
    throw new Error('Comments are not allowed in 0002 migrations');
  }
  const parts: string[] = [];
  let current = '';
  let inQuote = false;
  let inDollar = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i] ?? '';
    if (inDollar) {
      if (ch === '$' && sql[i + 1] === '$') {
        current += '$$';
        i++;
        inDollar = false;
      } else {
        current += ch;
      }
      continue;
    }
    if (inQuote) {
      if (ch === "'") {
        if (sql[i + 1] === "'") {
          current += "''";
          i++;
        } else {
          inQuote = false;
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'") {
      inQuote = true;
      current += ch;
      continue;
    }
    if (ch === '$') {
      if (sql[i + 1] !== '$') throw new Error('Only $$ dollar quoting is supported');
      inDollar = true;
      current += '$$';
      i++;
      continue;
    }
    if (ch === ';') {
      if (current.trim() !== '') parts.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (inQuote || inDollar) throw new Error('Unterminated quote while splitting statements');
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

function parsePrivileges(raw: string): string[] {
  const privileges = raw.split(',').map((p) => p.trim());
  for (const privilege of privileges) {
    if (!ALLOWED_PRIVILEGES.has(privilege)) throw new Error(`Unknown privilege ${privilege}`);
  }
  return privileges;
}

function parseAclStatement(statement: string): ParsedGrant {
  const sequenceMatch =
    /^GRANT ([A-Z, ]+) ON SEQUENCE ([a-z_][a-z0-9_]*) TO ([a-z_][a-z0-9_]*)$/.exec(statement);
  if (sequenceMatch && sequenceMatch[1] && sequenceMatch[2] && sequenceMatch[3]) {
    return {
      action: 'GRANT',
      kind: 'sequence',
      target: sequenceMatch[2],
      privileges: parsePrivileges(sequenceMatch[1]),
      columns: null,
      role: sequenceMatch[3],
    };
  }
  const columnMatch =
    /^GRANT ([A-Z, ]+) \(([^()]+)\) ON (?:public\.)?([a-z_][a-z0-9_]*) TO ([a-z_][a-z0-9_]*)$/.exec(
      statement,
    );
  if (columnMatch && columnMatch[1] && columnMatch[2] && columnMatch[3] && columnMatch[4]) {
    const privileges = parsePrivileges(columnMatch[1]);
    const columns = parseIdentifierList(columnMatch[2]);
    if (
      !sameList(privileges, ['INSERT']) ||
      columns.length === 0 ||
      new Set(columns).size !== columns.length
    ) {
      throw new Error(`Unsupported column grant: ${statement}`);
    }
    return {
      action: 'GRANT',
      kind: 'table',
      target: columnMatch[3],
      privileges,
      columns,
      role: columnMatch[4],
    };
  }
  const tableMatch =
    /^GRANT ([A-Z, ]+) ON (?:public\.)?([a-z_][a-z0-9_]*) TO ([a-z_][a-z0-9_]*)$/.exec(statement);
  if (tableMatch && tableMatch[1] && tableMatch[2] && tableMatch[3]) {
    return {
      action: 'GRANT',
      kind: 'table',
      target: tableMatch[2],
      privileges: parsePrivileges(tableMatch[1]),
      columns: null,
      role: tableMatch[3],
    };
  }
  const revokeMatch =
    /^REVOKE ([A-Z, ]+) ON (?:public\.)?([a-z_][a-z0-9_]*) FROM ([a-z_][a-z0-9_]*)$/.exec(
      statement,
    );
  if (revokeMatch && revokeMatch[1] && revokeMatch[2] && revokeMatch[3]) {
    return {
      action: 'REVOKE',
      kind: 'table',
      target: revokeMatch[2],
      privileges: parsePrivileges(revokeMatch[1]),
      columns: null,
      role: revokeMatch[3],
    };
  }
  throw new Error(`Bad or unsupported ACL statement: ${statement}`);
}

function parseFunctionStatement(statement: string): readonly [string, ParsedFunction] {
  const match =
    /^CREATE FUNCTION ([a-z_][a-z0-9_]*)\(\) RETURNS trigger LANGUAGE plpgsql(?: SET search_path = ([a-z0-9_, ]+))? AS \$\$([\s\S]*)\$\$$/.exec(
      statement,
    );
  if (!match || !match[1] || match[3] === undefined) {
    throw new Error(`Bad or unsupported CREATE FUNCTION: ${statement}`);
  }
  const body = normalizeSqlExpression(match[3]);
  if (/\b(COMMIT|ROLLBACK|SECURITY DEFINER)\b/i.test(body)) {
    throw new Error('Trigger function must be transaction-scoped SECURITY INVOKER without COMMIT');
  }
  return [
    match[1],
    {
      body,
      searchPath: match[2] ? normalizeSqlExpression(match[2]) : '',
    },
  ];
}

function parseTriggerStatement(statement: string): ParsedTrigger {
  const match =
    /^CREATE TRIGGER ([a-z_][a-z0-9_]*) (BEFORE|AFTER) (INSERT|UPDATE|DELETE) ON ([a-z_][a-z0-9_]*)(?: REFERENCING NEW TABLE AS ([a-z_][a-z0-9_]*))? FOR EACH (ROW|STATEMENT) EXECUTE FUNCTION ([a-z_][a-z0-9_]*)\(\)$/.exec(
      statement,
    );
  if (!match || !match[1] || !match[2] || !match[3] || !match[4] || !match[6] || !match[7]) {
    throw new Error(`Bad or unsupported CREATE TRIGGER: ${statement}`);
  }
  const level = match[6] as 'ROW' | 'STATEMENT';
  const transitionTable = match[5] ?? null;
  if (level === 'ROW' && transitionTable !== null) {
    throw new Error(`ROW trigger cannot declare a transition table: ${statement}`);
  }
  if (level === 'STATEMENT' && transitionTable === null) {
    throw new Error(`STATEMENT trigger must declare NEW TABLE transition table: ${statement}`);
  }
  return {
    name: match[1],
    timing: match[2],
    event: match[3],
    table: match[4],
    level,
    transitionTable,
    functionName: match[7],
  };
}

function parseDocSql(sql: string): ParsedDocSchema {
  const tables = new Map<string, ParsedTable>();
  const policies: ParsedPolicy[] = [];
  const rlsEnabled = new Map<string, number>();
  const rlsForced = new Map<string, number>();
  const acl: ParsedGrant[] = [];
  const functions = new Map<string, ParsedFunction>();
  const triggers: ParsedTrigger[] = [];
  const drops: string[] = [];
  const functionDrops: string[] = [];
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
    } else if (statement.startsWith('GRANT ') || statement.startsWith('REVOKE ')) {
      acl.push(parseAclStatement(statement));
    } else if (statement.startsWith('CREATE FUNCTION ')) {
      const [name, fn] = parseFunctionStatement(statement);
      if (functions.has(name)) throw new Error(`Duplicate function ${name}`);
      functions.set(name, fn);
    } else if (statement.startsWith('CREATE TRIGGER ')) {
      triggers.push(parseTriggerStatement(statement));
    } else if (statement.startsWith('DROP TABLE ')) {
      const match = /^DROP TABLE IF EXISTS ([a-z_][a-z0-9_]*)$/.exec(statement);
      if (!match || !match[1]) throw new Error(`Bad DROP TABLE: ${statement}`);
      drops.push(match[1]);
    } else if (statement.startsWith('DROP FUNCTION ')) {
      const match = /^DROP FUNCTION IF EXISTS ([a-z_][a-z0-9_]*)\(\)$/.exec(statement);
      if (!match || !match[1]) throw new Error(`Bad DROP FUNCTION: ${statement}`);
      functionDrops.push(match[1]);
    } else {
      throw new Error(`Unsupported statement kind: ${statement}`);
    }
  }
  return {
    tables,
    policies,
    rlsEnabled,
    rlsForced,
    acl,
    functions,
    triggers,
    drops,
    functionDrops,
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

function simulateTablePrivileges(
  acl: readonly ParsedGrant[],
  table: ParsedTable,
  role: string,
): {
  readonly tableWide: Set<string>;
  readonly columnNames: string[];
  readonly hasColumnPrivilege: (column: string, privilege: string) => boolean;
} {
  const tableWide = new Set<string>();
  const columnPrivs = new Map<string, Set<string>>();
  for (const column of table.columns.keys()) columnPrivs.set(column, new Set<string>());

  for (const entry of acl) {
    if (entry.kind !== 'table' || entry.target !== table.name || entry.role !== role) continue;
    if (entry.action === 'GRANT') {
      if (entry.columns === null) {
        for (const privilege of entry.privileges) tableWide.add(privilege);
      } else {
        for (const column of entry.columns) {
          const columnSet = columnPrivs.get(column);
          if (!columnSet) throw new Error(`Grant on unknown column ${table.name}.${column}`);
          for (const privilege of entry.privileges) columnSet.add(privilege);
        }
      }
    } else if (entry.columns === null) {
      for (const privilege of entry.privileges) {
        tableWide.delete(privilege);
        for (const columnSet of columnPrivs.values()) columnSet.delete(privilege);
      }
    }
  }

  return {
    tableWide,
    columnNames: [...columnPrivs.keys()],
    hasColumnPrivilege: (column, privilege) =>
      tableWide.has(privilege) || (columnPrivs.get(column)?.has(privilege) ?? false),
  };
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
  if (up.statementCount !== 18 || up.drops.length !== 0) {
    throw new Error(
      'Up must contain only the expected table, seq trigger, RLS, policy, grant/revoke statements',
    );
  }

  const docUpdates = up.tables.get('doc_updates');
  const pageSnapshots = up.tables.get('page_snapshots');
  if (!docUpdates || !pageSnapshots) throw new Error('Missing expected 0002 tables');
  assertExactColumns(docUpdates, [
    ['workspace_id', 'uuid', null],
    ['page_id', 'uuid', null],
    ['seq', 'bigint', null],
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
    up.functions.size !== 3 ||
    up.functions.get(SEQ_FUNCTION_NAME)?.body !== SEQ_FUNCTION_BODY ||
    up.functions.get(SEQ_GUARD_FUNCTION_NAME)?.body !== SEQ_GUARD_FUNCTION_BODY ||
    up.functions.get(MULTI_ROW_FUNCTION_NAME)?.body !== MULTI_ROW_FUNCTION_BODY ||
    up.functions.get(SEQ_FUNCTION_NAME)?.searchPath !== FUNCTION_SEARCH_PATH ||
    up.functions.get(SEQ_GUARD_FUNCTION_NAME)?.searchPath !== FUNCTION_SEARCH_PATH ||
    up.functions.get(MULTI_ROW_FUNCTION_NAME)?.searchPath !== FUNCTION_SEARCH_PATH ||
    up.triggers.length !== 3 ||
    up.triggers[0]?.name !== SEQ_TRIGGER_NAME ||
    up.triggers[0]?.timing !== 'BEFORE' ||
    up.triggers[0]?.event !== 'INSERT' ||
    up.triggers[0]?.table !== 'doc_updates' ||
    up.triggers[0]?.level !== 'ROW' ||
    up.triggers[0]?.transitionTable !== null ||
    up.triggers[0]?.functionName !== SEQ_FUNCTION_NAME ||
    up.triggers[1]?.name !== SEQ_GUARD_TRIGGER_NAME ||
    up.triggers[1]?.timing !== 'BEFORE' ||
    up.triggers[1]?.event !== 'UPDATE' ||
    up.triggers[1]?.table !== 'doc_updates' ||
    up.triggers[1]?.level !== 'ROW' ||
    up.triggers[1]?.transitionTable !== null ||
    up.triggers[1]?.functionName !== SEQ_GUARD_FUNCTION_NAME ||
    up.triggers[2]?.name !== MULTI_ROW_TRIGGER_NAME ||
    up.triggers[2]?.timing !== 'AFTER' ||
    up.triggers[2]?.event !== 'INSERT' ||
    up.triggers[2]?.table !== 'doc_updates' ||
    up.triggers[2]?.level !== 'STATEMENT' ||
    up.triggers[2]?.transitionTable !== 'new_rows' ||
    up.triggers[2]?.functionName !== MULTI_ROW_FUNCTION_NAME
  ) {
    throw new Error(
      'Per-page seq allocation, seq-update guard, and single-row insert guard required',
    );
  }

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

  const grants = up.acl.filter((a) => a.action === 'GRANT');
  const revokes = up.acl.filter((a) => a.action === 'REVOKE');
  const revokeDoc = revokes[0];
  if (
    grants.length !== 3 ||
    revokes.length !== 1 ||
    up.acl.length !== 4 ||
    grants.length + revokes.length !== up.acl.length ||
    !up.acl.every(
      (a) =>
        a.kind === 'table' &&
        a.role === 'notnote_app' &&
        (a.target === 'doc_updates' || a.target === 'page_snapshots'),
    ) ||
    !revokeDoc ||
    revokeDoc.target !== 'doc_updates' ||
    revokeDoc.columns !== null ||
    !sameList(sortedValues(revokeDoc.privileges), ['INSERT'])
  ) {
    throw new Error('Expected only notnote_app table grants plus one doc_updates INSERT revoke');
  }

  const docSimulation = simulateTablePrivileges(up.acl, docUpdates, 'notnote_app');
  const docInsertColumns = docSimulation.columnNames
    .filter((column) => docSimulation.hasColumnPrivilege(column, 'INSERT'))
    .sort();
  if (
    !sameList([...docSimulation.tableWide].sort(), ['SELECT']) ||
    !sameList(docInsertColumns, ['created_at', 'page_id', 'update', 'workspace_id']) ||
    !docSimulation.columnNames.every(
      (column) =>
        docSimulation.hasColumnPrivilege(column, 'SELECT') &&
        !docSimulation.hasColumnPrivilege(column, 'UPDATE') &&
        !docSimulation.hasColumnPrivilege(column, 'DELETE'),
    )
  ) {
    throw new Error('doc_updates effective privileges must be SELECT plus non-seq INSERT only');
  }

  const snapGrants = grants.filter((g) => g.target === 'page_snapshots');
  const snapGrant = snapGrants[0];
  if (
    snapGrants.length !== 1 ||
    !snapGrant ||
    snapGrant.columns !== null ||
    !sameList(sortedValues(snapGrant.privileges), CRUD_PRIVILEGES) ||
    revokes.some((r) => r.target === 'page_snapshots')
  ) {
    throw new Error('page_snapshots grant invariant failed');
  }

  if (
    down.statementCount !== 5 ||
    !sameList(down.drops, ['page_snapshots', 'doc_updates']) ||
    !sameList(down.functionDrops, [
      MULTI_ROW_FUNCTION_NAME,
      SEQ_GUARD_FUNCTION_NAME,
      SEQ_FUNCTION_NAME,
    ]) ||
    down.tables.size !== 0 ||
    down.policies.length !== 0 ||
    down.rlsEnabled.size !== 0 ||
    down.rlsForced.size !== 0 ||
    down.acl.length !== 0 ||
    down.functions.size !== 0 ||
    down.triggers.length !== 0 ||
    !sameSet(down.drops, [...up.tables.keys()])
  ) {
    throw new Error(
      'down.sql must drop exactly the two new tables and the three trigger functions',
    );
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
      { version: '0003', name: '0003_page_features' },
      { version: '0004', name: '0004_comments' },
      { version: '0005', name: '0005_files' },
      { version: '0006', name: '0006_page_search' },
      { version: '0007', name: '0007_database_parent' },
      { version: '0008', name: '0008_group_members' },
      { version: '0009', name: '0009_api_tokens' },
      { version: '0010', name: '0010_page_versions' },
    ]);
    expect(loaded[1]?.upSql).toBe(upSql);
    expect(loaded[1]?.downSql).toBe(downSql);
    expect(upSql.length).toBeGreaterThan(0);
    expect(downSql.length).toBeGreaterThan(0);
  });

  it('passes validateDocUpdatesMigration on the real 0002 pair with concrete invariants', async () => {
    const { upSql, downSql } = await read0002Pair();
    expect(() => validateDocUpdatesMigration(upSql, downSql)).not.toThrow();

    const parsed = parseDocSql(upSql);
    expect(parsed.tables.get('doc_updates')?.columns.get('update')?.type).toBe('bytea');
    expect(parsed.tables.get('doc_updates')?.columns.get('seq')?.type).toBe('bigint');
    expect(parsed.tables.get('doc_updates')?.columns.get('seq')?.defaultExpr).toBeNull();
    expect(parsed.tables.get('doc_updates')?.columns.get('created_at')?.defaultExpr).toBe('now()');
    expect(parsed.tables.get('page_snapshots')?.columns.get('version')?.type).toBe('bigint');
    expect(parsed.tables.get('page_snapshots')?.columns.get('sha256')?.type).toBe('text');
    expect(parsed.tables.get('page_snapshots')?.columns.get('updated_at')?.defaultExpr).toBe(
      'now()',
    );
    expect(parsed.functions.get(SEQ_FUNCTION_NAME)?.body).toContain('pg_advisory_xact_lock');
    expect(parsed.functions.get(SEQ_FUNCTION_NAME)?.body).not.toContain('pg_advisory_lock(');
    expect(parsed.functions.get(SEQ_FUNCTION_NAME)?.body).toContain('NEW.seq <= high_water');
    expect(parsed.functions.get(SEQ_FUNCTION_NAME)?.body).toContain('FROM public.doc_updates');
    expect(parsed.functions.get(SEQ_GUARD_FUNCTION_NAME)?.body).toContain('IS DISTINCT FROM');
    expect(parsed.functions.get(SEQ_FUNCTION_NAME)?.searchPath).toBe(FUNCTION_SEARCH_PATH);
    expect(parsed.functions.get(SEQ_GUARD_FUNCTION_NAME)?.searchPath).toBe(FUNCTION_SEARCH_PATH);
    expect(parsed.functions.get(MULTI_ROW_FUNCTION_NAME)?.searchPath).toBe(FUNCTION_SEARCH_PATH);
    expect(parsed.triggers).toEqual([
      {
        name: SEQ_TRIGGER_NAME,
        timing: 'BEFORE',
        event: 'INSERT',
        table: 'doc_updates',
        level: 'ROW',
        transitionTable: null,
        functionName: SEQ_FUNCTION_NAME,
      },
      {
        name: SEQ_GUARD_TRIGGER_NAME,
        timing: 'BEFORE',
        event: 'UPDATE',
        table: 'doc_updates',
        level: 'ROW',
        transitionTable: null,
        functionName: SEQ_GUARD_FUNCTION_NAME,
      },
      {
        name: MULTI_ROW_TRIGGER_NAME,
        timing: 'AFTER',
        event: 'INSERT',
        table: 'doc_updates',
        level: 'STATEMENT',
        transitionTable: 'new_rows',
        functionName: MULTI_ROW_FUNCTION_NAME,
      },
    ]);
    const docGrants = parsed.acl.filter((g) => g.action === 'GRANT' && g.target === 'doc_updates');
    const docTableGrants = docGrants.filter((g) => g.columns === null);
    const docInsertColGrants = docGrants.filter((g) => g.columns !== null);
    expect(docGrants).toHaveLength(2);
    expect(docTableGrants).toHaveLength(1);
    expect(sortedValues(docTableGrants[0]?.privileges ?? [])).toEqual(['SELECT']);
    expect(docInsertColGrants).toHaveLength(1);
    expect(sortedValues(docInsertColGrants[0]?.privileges ?? [])).toEqual(['INSERT']);
    expect(sortedValues(docInsertColGrants[0]?.columns ?? [])).toEqual([
      'created_at',
      'page_id',
      'update',
      'workspace_id',
    ]);
    expect(docInsertColGrants[0]?.columns ?? []).not.toContain('seq');
    const docRevokes = parsed.acl.filter(
      (a) => a.action === 'REVOKE' && a.target === 'doc_updates',
    );
    expect(docRevokes).toHaveLength(1);
    expect(sortedValues(docRevokes[0]?.privileges ?? [])).toEqual(['INSERT']);
    expect(docRevokes[0]?.columns).toBeNull();
    const snapGrants = parsed.acl.filter(
      (g) => g.action === 'GRANT' && g.target === 'page_snapshots',
    );
    expect(snapGrants).toHaveLength(1);
    expect(sortedValues(snapGrants[0]?.privileges ?? [])).toEqual(CRUD_PRIVILEGES);
    expect(snapGrants[0]?.columns).toBeNull();
    expect(
      parsed.acl.filter((a) => a.action === 'REVOKE' && a.target === 'page_snapshots'),
    ).toHaveLength(0);
  });

  it('rejects weakened 0002 fixtures across RLS, policies, FKs, seq lock, grants, and down', async () => {
    const { upSql, downSql } = await read0002Pair();
    const pred = `USING (${TENANT_PREDICATE}) WITH CHECK (${TENANT_PREDICATE})`;
    const rawPred = `USING (workspace_id = current_setting('app.workspace_id', true)::uuid) WITH CHECK (workspace_id = current_setting('app.workspace_id', true)::uuid)`;
    const policyDoc = `CREATE POLICY tenant_isolation ON doc_updates FOR ALL ${pred};`;
    const policySnap = `CREATE POLICY tenant_isolation ON page_snapshots FOR ALL ${pred};`;
    const fkPageSnap =
      'CONSTRAINT page_snapshots_page_fk FOREIGN KEY (workspace_id, page_id) REFERENCES pages (workspace_id, id) ON DELETE CASCADE';
    const grantDocSelect = 'GRANT SELECT ON doc_updates TO notnote_app;';
    const grantDocInsert =
      'GRANT INSERT (workspace_id, page_id, update, created_at) ON public.doc_updates TO notnote_app;';
    const revokeDocInsert = 'REVOKE INSERT ON public.doc_updates FROM notnote_app;';
    const twoLineRevokeGrant = `${revokeDocInsert}\n${grantDocInsert}`;
    const grantSnap = 'GRANT SELECT, INSERT, UPDATE, DELETE ON page_snapshots TO notnote_app;';
    const triggerStmt =
      'CREATE TRIGGER doc_updates_assign_seq BEFORE INSERT ON doc_updates FOR EACH ROW EXECUTE FUNCTION assign_doc_update_seq();';
    const guardTriggerStmt =
      'CREATE TRIGGER doc_updates_prevent_seq_update BEFORE UPDATE ON doc_updates FOR EACH ROW EXECUTE FUNCTION prevent_doc_update_seq_update();';
    const multiRowTriggerStmt =
      'CREATE TRIGGER doc_updates_reject_multi_row AFTER INSERT ON doc_updates REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION reject_multi_row_doc_update();';
    const seqFnHeader = `CREATE FUNCTION assign_doc_update_seq() RETURNS trigger LANGUAGE plpgsql SET search_path = ${FUNCTION_SEARCH_PATH} AS $$\nDECLARE`;
    const multiRowFnHeader = `CREATE FUNCTION reject_multi_row_doc_update() RETURNS trigger LANGUAGE plpgsql SET search_path = ${FUNCTION_SEARCH_PATH} AS $$\nDECLARE`;
    const lockKey = 'hashtext(NEW.workspace_id::text), hashtext(NEW.page_id::text)';

    const upCases: ReadonlyArray<readonly [string, string, string]> = [
      ['doc_updates force RLS removed', 'ALTER TABLE doc_updates FORCE ROW LEVEL SECURITY;\n', ''],
      [
        'page_snapshots force RLS removed',
        'ALTER TABLE page_snapshots FORCE ROW LEVEL SECURITY;\n',
        '',
      ],
      [
        'page_snapshots force to enable',
        'ALTER TABLE page_snapshots FORCE ROW LEVEL SECURITY;',
        'ALTER TABLE page_snapshots ENABLE ROW LEVEL SECURITY;',
      ],
      [
        'page_snapshots enable removed',
        'ALTER TABLE page_snapshots ENABLE ROW LEVEL SECURITY;\n',
        '',
      ],
      [
        'doc_updates policy true',
        policyDoc,
        'CREATE POLICY tenant_isolation ON doc_updates FOR ALL USING (true) WITH CHECK (true);',
      ],
      [
        'page_snapshots policy no NULLIF',
        policySnap,
        `CREATE POLICY tenant_isolation ON page_snapshots FOR ALL ${rawPred};`,
      ],
      [
        'doc_updates no WITH CHECK',
        policyDoc,
        `CREATE POLICY tenant_isolation ON doc_updates FOR ALL USING (${TENANT_PREDICATE});`,
      ],
      [
        'doc_updates FK non-composite',
        'CONSTRAINT doc_updates_page_fk FOREIGN KEY (workspace_id, page_id) REFERENCES pages (workspace_id, id)',
        'CONSTRAINT doc_updates_page_fk FOREIGN KEY (page_id) REFERENCES pages (id)',
      ],
      ['page_snapshots FK removed', `,\n  ${fkPageSnap}`, ''],
      [
        'page FK no CASCADE',
        fkPageSnap,
        fkPageSnap.replace('ON DELETE CASCADE', 'ON DELETE RESTRICT'),
      ],
      [
        'workspace FK wrong target',
        'CONSTRAINT page_snapshots_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces (id)',
        'CONSTRAINT page_snapshots_workspace_fk FOREIGN KEY (workspace_id, page_id) REFERENCES pages (workspace_id, id)',
      ],
      ['update nullable', '  update bytea NOT NULL,', '  update bytea,'],
      ['update type text', '  update bytea NOT NULL,', '  update text NOT NULL,'],
      ['seq type uuid', '  seq bigint NOT NULL,', '  seq uuid NOT NULL,'],
      ['seq regresses to bigserial', '  seq bigint NOT NULL,', '  seq bigserial NOT NULL,'],
      [
        'created_at no default',
        '  created_at timestamptz NOT NULL DEFAULT now(),',
        '  created_at timestamptz NOT NULL,',
      ],
      [
        'updated_at no default',
        '  updated_at timestamptz NOT NULL DEFAULT now(),',
        '  updated_at timestamptz NOT NULL,',
      ],
      ['reintroduces sequence USAGE grant', grantSnap, `${grantSnap}\n${SEQ_GRANT_LINE}`],
      [
        'grant INSERT omitted on doc_updates',
        grantDocInsert,
        'GRANT SELECT ON public.doc_updates TO notnote_app;',
      ],
      [
        'doc_updates regains table-wide INSERT/UPDATE/DELETE grants',
        grantDocSelect,
        'GRANT SELECT, INSERT, UPDATE, DELETE ON public.doc_updates TO notnote_app;',
      ],
      [
        'table-wide INSERT restored on doc_updates',
        grantDocInsert,
        'GRANT INSERT ON public.doc_updates TO notnote_app;',
      ],
      [
        'seq included in doc_updates INSERT column grant',
        grantDocInsert,
        'GRANT INSERT (workspace_id, page_id, seq, update, created_at) ON public.doc_updates TO notnote_app;',
      ],
      [
        'INSERT column grant omits update',
        grantDocInsert,
        'GRANT INSERT (workspace_id, page_id, created_at) ON public.doc_updates TO notnote_app;',
      ],
      [
        'INSERT column grant omits created_at',
        grantDocInsert,
        'GRANT INSERT (workspace_id, page_id, update) ON public.doc_updates TO notnote_app;',
      ],
      ['REVOKE INSERT removed', `${revokeDocInsert}\n`, ''],
      [
        'REVOKE moved after GRANT INSERT',
        twoLineRevokeGrant,
        `${grantDocInsert}\n${revokeDocInsert}`,
      ],
      ['doc_updates SELECT grant removed', `${grantDocSelect}\n`, ''],
      [
        'doc_updates table-wide UPDATE granted',
        grantDocSelect,
        `${grantDocSelect}\nGRANT UPDATE ON public.doc_updates TO notnote_app;`,
      ],
      [
        'doc_updates column-scoped UPDATE granted',
        grantDocSelect,
        `${grantDocSelect}\nGRANT UPDATE (update) ON public.doc_updates TO notnote_app;`,
      ],
      [
        'duplicate column in INSERT grant list',
        grantDocInsert,
        'GRANT INSERT (workspace_id, workspace_id, page_id, update, created_at) ON public.doc_updates TO notnote_app;',
      ],
      [
        'grant to postgres',
        grantSnap,
        'GRANT SELECT, INSERT, UPDATE, DELETE ON page_snapshots TO postgres;',
      ],
      [
        'PK without workspace',
        'CONSTRAINT doc_updates_pkey PRIMARY KEY (workspace_id, page_id, seq)',
        'CONSTRAINT doc_updates_pkey PRIMARY KEY (page_id, seq)',
      ],
      ['xact lock removed from function', `  ${LOCK_CALL}\n`, ''],
      [
        'seq lookup table unqualified (pg_temp shadowable)',
        'FROM public.doc_updates',
        'FROM doc_updates',
      ],
      [
        'pg_temp listed first in seq function search_path',
        seqFnHeader,
        `CREATE FUNCTION assign_doc_update_seq() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_temp, public AS $$\nDECLARE`,
      ],
      [
        'pg_temp omitted from seq function search_path',
        seqFnHeader,
        `CREATE FUNCTION assign_doc_update_seq() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$\nDECLARE`,
      ],
      [
        'search_path setting removed from seq function',
        seqFnHeader,
        'CREATE FUNCTION assign_doc_update_seq() RETURNS trigger LANGUAGE plpgsql AS $$\nDECLARE',
      ],
      [
        'search_path setting removed from seq guard function',
        `CREATE FUNCTION prevent_doc_update_seq_update() RETURNS trigger LANGUAGE plpgsql SET search_path = ${FUNCTION_SEARCH_PATH} AS $$\nBEGIN`,
        'CREATE FUNCTION prevent_doc_update_seq_update() RETURNS trigger LANGUAGE plpgsql AS $$\nBEGIN',
      ],
      [
        'session lock instead of xact lock',
        `pg_advisory_xact_lock(${lockKey})`,
        `pg_advisory_lock(${lockKey})`,
      ],
      [
        'global lock key drops page key',
        `pg_advisory_xact_lock(${lockKey})`,
        "pg_advisory_xact_lock(hashtext('doc_updates'))",
      ],
      ['counter IF guard removed', '  IF NEW.seq IS NULL THEN\n', ''],
      [
        'counter ignores page_id in max',
        'WHERE workspace_id = NEW.workspace_id AND page_id = NEW.page_id;',
        'WHERE workspace_id = NEW.workspace_id;',
      ],
      ['counter max default off by one', 'COALESCE(max(seq), 0)', 'COALESCE(max(seq), 1)'],
      [
        'explicit seq below high-water allowed',
        'ELSIF NEW.seq <= high_water THEN',
        'ELSIF FALSE THEN',
      ],
      ['explicit seq equal to high-water allowed', 'NEW.seq <= high_water', 'NEW.seq < high_water'],
      [
        'explicit seq error code changed',
        "NEW.seq, high_water USING ERRCODE = '22000';",
        "NEW.seq, high_water USING ERRCODE = '22001';",
      ],
      ['seq trigger removed', `${triggerStmt}\n`, ''],
      [
        'trigger AFTER instead of BEFORE',
        'BEFORE INSERT ON doc_updates FOR EACH ROW',
        'AFTER INSERT ON doc_updates FOR EACH ROW',
      ],
      [
        'trigger on wrong table',
        'BEFORE INSERT ON doc_updates FOR EACH ROW',
        'BEFORE INSERT ON page_snapshots FOR EACH ROW',
      ],
      [
        'trigger calls different function',
        'EXECUTE FUNCTION assign_doc_update_seq()',
        'EXECUTE FUNCTION other_fn()',
      ],
      ['seq update guard trigger removed', `${guardTriggerStmt}\n`, ''],
      [
        'seq update guard AFTER instead of BEFORE',
        'BEFORE UPDATE ON doc_updates FOR EACH ROW',
        'AFTER UPDATE ON doc_updates FOR EACH ROW',
      ],
      [
        'seq update guard body weakened',
        'IF NEW.seq IS DISTINCT FROM OLD.seq THEN',
        'IF FALSE THEN',
      ],
      ['multi-row insert guard trigger removed', `${multiRowTriggerStmt}\n`, ''],
      [
        'multi-row insert guard changed to BEFORE instead of AFTER',
        multiRowTriggerStmt,
        multiRowTriggerStmt.replace(' AFTER INSERT ', ' BEFORE INSERT '),
      ],
      [
        'multi-row insert guard changed to row-level without transition table',
        multiRowTriggerStmt,
        'CREATE TRIGGER doc_updates_reject_multi_row AFTER INSERT ON doc_updates FOR EACH ROW EXECUTE FUNCTION reject_multi_row_doc_update();',
      ],
      [
        'multi-row insert guard on wrong table',
        multiRowTriggerStmt,
        multiRowTriggerStmt.replace('ON doc_updates', 'ON page_snapshots'),
      ],
      [
        'multi-row insert guard threshold weakened',
        'IF row_count > 1 THEN',
        'IF row_count > 2 THEN',
      ],
      ['multi-row insert guard condition disabled', 'IF row_count > 1 THEN', 'IF FALSE THEN'],
      [
        'multi-row insert guard count query bypassed',
        'SELECT count(*) INTO row_count FROM new_rows;',
        'SELECT 1 INTO row_count;',
      ],
      [
        'pg_temp listed first in multi-row guard search_path',
        multiRowFnHeader,
        'CREATE FUNCTION reject_multi_row_doc_update() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_temp AS $$\nDECLARE',
      ],
      [
        'search_path setting removed from multi-row guard function',
        multiRowFnHeader,
        'CREATE FUNCTION reject_multi_row_doc_update() RETURNS trigger LANGUAGE plpgsql AS $$\nDECLARE',
      ],
      [
        'IF NOT EXISTS on table',
        'CREATE TABLE doc_updates (',
        'CREATE TABLE IF NOT EXISTS doc_updates (',
      ],
      ['up BEGIN', 'CREATE TABLE doc_updates (', 'BEGIN;\nCREATE TABLE doc_updates ('],
    ];

    const downCases: ReadonlyArray<readonly [string, string, string]> = [
      ['down missing drop', 'DROP TABLE IF EXISTS page_snapshots;\n', ''],
      [
        'down drops ledger',
        'DROP TABLE IF EXISTS doc_updates;',
        'DROP TABLE IF EXISTS doc_updates;\nDROP TABLE IF EXISTS schema_migrations;',
      ],
      [
        'down drops pages',
        'DROP TABLE IF EXISTS doc_updates;',
        'DROP TABLE IF EXISTS doc_updates;\nDROP TABLE IF EXISTS pages;',
      ],
      [
        'down CASCADE',
        'DROP TABLE IF EXISTS doc_updates;',
        'DROP TABLE IF EXISTS doc_updates CASCADE;',
      ],
      ['down missing function drop', `DROP FUNCTION IF EXISTS ${SEQ_FUNCTION_NAME}();\n`, ''],
      [
        'down missing seq guard function drop',
        `DROP FUNCTION IF EXISTS ${SEQ_GUARD_FUNCTION_NAME}();\n`,
        '',
      ],
      [
        'down missing multi-row guard function drop',
        `DROP FUNCTION IF EXISTS ${MULTI_ROW_FUNCTION_NAME}();\n`,
        '',
      ],
      [
        'down function drop CASCADE',
        `DROP FUNCTION IF EXISTS ${SEQ_FUNCTION_NAME}();`,
        `DROP FUNCTION IF EXISTS ${SEQ_FUNCTION_NAME}() CASCADE;`,
      ],
    ];

    const mutations = [
      ...upCases.map(([name, needle, replacement]) => ({
        name,
        up: replaceOnceOrThrow(upSql, needle, replacement),
        down: downSql,
      })),
      ...downCases.map(([name, needle, replacement]) => ({
        name,
        up: upSql,
        down: replaceOnceOrThrow(downSql, needle, replacement),
      })),
      { name: 'up COMMIT', up: `${upSql}\nCOMMIT;\n`, down: downSql },
    ];

    expect(mutations.length).toBeGreaterThanOrEqual(30);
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

  it('keeps ADR-003 doc_updates grant note in sync with the column-level INSERT grant', async () => {
    const adr = await readFile(
      new URL('../../../docs/adr/0003-yjs-source-of-truth.md', import.meta.url),
      'utf8',
    );
    expect(adr).toContain(
      '`notnote_app` receives `SELECT` and column-scoped `INSERT (workspace_id, page_id, update, created_at)` on `doc_updates`',
    );
    expect(adr).toContain('not table-wide INSERT and never column `seq`');
    expect(adr).toContain(
      'runtime appends always use trigger-allocated `seq` and cannot pin a page near bigint max',
    );
    expect(adr).toContain('explicit higher `seq` backfills remain admin-only');
    expect(adr).not.toContain('`notnote_app` receives `SELECT, INSERT` on `doc_updates`');
    expect(adr).toContain('`SELECT, INSERT, UPDATE, DELETE` on `page_snapshots`');
  });
});
