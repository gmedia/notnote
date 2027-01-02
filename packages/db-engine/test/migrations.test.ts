import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NotNoteError } from '@notnote/shared';
import { SCHEMA_MIGRATIONS_TABLE_SQL, loadMigrations, parseMigrationFileNames } from '../src/index';

interface ParsedColumn {
  readonly name: string;
  readonly type: string;
  readonly notNull: boolean;
  readonly primaryKey: boolean;
  readonly unique: boolean;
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
  primaryKey: string[];
  readonly uniques: string[][];
  readonly foreignKeys: ParsedForeignKey[];
}

interface ParsedPolicy {
  readonly name: string;
  readonly table: string;
  readonly command: string;
  readonly using: string | null;
  readonly withCheck: string | null;
}

interface ParsedIndex {
  readonly name: string;
  readonly table: string;
  readonly unique: boolean;
  readonly columns: readonly string[];
}

interface ParsedGrant {
  readonly privileges: readonly string[];
  readonly kind: 'table' | 'schema';
  readonly targets: readonly string[];
  readonly role: string;
}

interface ParsedPolicyDrop {
  readonly name: string;
  readonly table: string;
}

interface ExpectedForeignKey {
  readonly name: string;
  readonly localColumns: readonly string[];
  readonly targetTable: string;
  readonly targetColumns: readonly string[];
  readonly onDelete: string;
}

interface ParsedSchema {
  readonly tables: Map<string, ParsedTable>;
  readonly policies: ParsedPolicy[];
  readonly indexes: ParsedIndex[];
  readonly rlsEnabled: Map<string, number>;
  readonly rlsForced: Map<string, number>;
  readonly grants: ParsedGrant[];
  readonly drops: string[];
  readonly policyDrops: ParsedPolicyDrop[];
  readonly statementCount: number;
}

const TENANT_TABLES = [
  'memberships',
  'groups',
  'pages',
  'page_ancestors',
  'blocks',
  'databases',
  'data_sources',
  'properties',
  'rows',
  'relations',
  'views',
  'grants',
] as const;

const EXPECTED_TABLES = ['schema_migrations', 'workspaces', 'users', ...TENANT_TABLES]
  .slice()
  .sort();

const TENANT_PREDICATE =
  "workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid";
const ROOT_PREDICATE = "id = NULLIF(current_setting('app.workspace_id', true), '')::uuid";
const USERS_PREDICATE =
  "EXISTS (SELECT 1 FROM memberships WHERE memberships.user_id = users.id AND memberships.workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)";

const EXPECTED_FOREIGN_KEYS: Readonly<Record<string, readonly ExpectedForeignKey[]>> = {
  schema_migrations: [],
  workspaces: [],
  users: [],
  memberships: [
    {
      name: 'memberships_workspace_fk',
      localColumns: ['workspace_id'],
      targetTable: 'workspaces',
      targetColumns: ['id'],
      onDelete: 'CASCADE',
    },
    {
      name: 'memberships_user_fk',
      localColumns: ['user_id'],
      targetTable: 'users',
      targetColumns: ['id'],
      onDelete: 'CASCADE',
    },
  ],
  groups: [
    {
      name: 'groups_workspace_fk',
      localColumns: ['workspace_id'],
      targetTable: 'workspaces',
      targetColumns: ['id'],
      onDelete: 'CASCADE',
    },
  ],
  pages: [
    {
      name: 'pages_workspace_fk',
      localColumns: ['workspace_id'],
      targetTable: 'workspaces',
      targetColumns: ['id'],
      onDelete: 'CASCADE',
    },
    {
      name: 'pages_parent_fk',
      localColumns: ['workspace_id', 'parent_id'],
      targetTable: 'pages',
      targetColumns: ['workspace_id', 'id'],
      onDelete: 'RESTRICT',
    },
  ],
  page_ancestors: [
    {
      name: 'page_ancestors_workspace_fk',
      localColumns: ['workspace_id'],
      targetTable: 'workspaces',
      targetColumns: ['id'],
      onDelete: 'CASCADE',
    },
    {
      name: 'page_ancestors_page_fk',
      localColumns: ['workspace_id', 'page_id'],
      targetTable: 'pages',
      targetColumns: ['workspace_id', 'id'],
      onDelete: 'CASCADE',
    },
    {
      name: 'page_ancestors_ancestor_fk',
      localColumns: ['workspace_id', 'ancestor_id'],
      targetTable: 'pages',
      targetColumns: ['workspace_id', 'id'],
      onDelete: 'CASCADE',
    },
  ],
  blocks: [
    {
      name: 'blocks_workspace_fk',
      localColumns: ['workspace_id'],
      targetTable: 'workspaces',
      targetColumns: ['id'],
      onDelete: 'CASCADE',
    },
    {
      name: 'blocks_page_fk',
      localColumns: ['workspace_id', 'page_id'],
      targetTable: 'pages',
      targetColumns: ['workspace_id', 'id'],
      onDelete: 'CASCADE',
    },
    {
      name: 'blocks_parent_fk',
      localColumns: ['workspace_id', 'parent_block_id'],
      targetTable: 'blocks',
      targetColumns: ['workspace_id', 'id'],
      onDelete: 'RESTRICT',
    },
  ],
  databases: [
    {
      name: 'databases_workspace_fk',
      localColumns: ['workspace_id'],
      targetTable: 'workspaces',
      targetColumns: ['id'],
      onDelete: 'CASCADE',
    },
  ],
  data_sources: [
    {
      name: 'data_sources_workspace_fk',
      localColumns: ['workspace_id'],
      targetTable: 'workspaces',
      targetColumns: ['id'],
      onDelete: 'CASCADE',
    },
    {
      name: 'data_sources_database_fk',
      localColumns: ['workspace_id', 'database_id'],
      targetTable: 'databases',
      targetColumns: ['workspace_id', 'id'],
      onDelete: 'CASCADE',
    },
  ],
  properties: [
    {
      name: 'properties_workspace_fk',
      localColumns: ['workspace_id'],
      targetTable: 'workspaces',
      targetColumns: ['id'],
      onDelete: 'CASCADE',
    },
    {
      name: 'properties_data_source_fk',
      localColumns: ['workspace_id', 'data_source_id'],
      targetTable: 'data_sources',
      targetColumns: ['workspace_id', 'id'],
      onDelete: 'CASCADE',
    },
  ],
  rows: [
    {
      name: 'rows_workspace_fk',
      localColumns: ['workspace_id'],
      targetTable: 'workspaces',
      targetColumns: ['id'],
      onDelete: 'CASCADE',
    },
    {
      name: 'rows_data_source_fk',
      localColumns: ['workspace_id', 'data_source_id'],
      targetTable: 'data_sources',
      targetColumns: ['workspace_id', 'id'],
      onDelete: 'CASCADE',
    },
    {
      name: 'rows_page_fk',
      localColumns: ['workspace_id', 'page_id'],
      targetTable: 'pages',
      targetColumns: ['workspace_id', 'id'],
      onDelete: 'CASCADE',
    },
  ],
  relations: [
    {
      name: 'relations_workspace_fk',
      localColumns: ['workspace_id'],
      targetTable: 'workspaces',
      targetColumns: ['id'],
      onDelete: 'CASCADE',
    },
    {
      name: 'relations_property_fk',
      localColumns: ['workspace_id', 'property_id'],
      targetTable: 'properties',
      targetColumns: ['workspace_id', 'id'],
      onDelete: 'CASCADE',
    },
    {
      name: 'relations_source_row_fk',
      localColumns: ['workspace_id', 'source_row_id'],
      targetTable: 'rows',
      targetColumns: ['workspace_id', 'id'],
      onDelete: 'CASCADE',
    },
    {
      name: 'relations_target_row_fk',
      localColumns: ['workspace_id', 'target_row_id'],
      targetTable: 'rows',
      targetColumns: ['workspace_id', 'id'],
      onDelete: 'CASCADE',
    },
  ],
  views: [
    {
      name: 'views_workspace_fk',
      localColumns: ['workspace_id'],
      targetTable: 'workspaces',
      targetColumns: ['id'],
      onDelete: 'CASCADE',
    },
    {
      name: 'views_data_source_fk',
      localColumns: ['workspace_id', 'data_source_id'],
      targetTable: 'data_sources',
      targetColumns: ['workspace_id', 'id'],
      onDelete: 'CASCADE',
    },
  ],
  grants: [
    {
      name: 'grants_workspace_fk',
      localColumns: ['workspace_id'],
      targetTable: 'workspaces',
      targetColumns: ['id'],
      onDelete: 'CASCADE',
    },
    {
      name: 'grants_page_fk',
      localColumns: ['workspace_id', 'page_id'],
      targetTable: 'pages',
      targetColumns: ['workspace_id', 'id'],
      onDelete: 'CASCADE',
    },
    {
      name: 'grants_database_fk',
      localColumns: ['workspace_id', 'database_id'],
      targetTable: 'databases',
      targetColumns: ['workspace_id', 'id'],
      onDelete: 'CASCADE',
    },
    {
      name: 'grants_group_fk',
      localColumns: ['workspace_id', 'group_id'],
      targetTable: 'groups',
      targetColumns: ['workspace_id', 'id'],
      onDelete: 'CASCADE',
    },
    {
      name: 'grants_user_fk',
      localColumns: ['user_id'],
      targetTable: 'users',
      targetColumns: ['id'],
      onDelete: 'CASCADE',
    },
  ],
};
const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;
const ALLOWED_TYPES = new Set(['uuid', 'text', 'integer', 'jsonb', 'timestamptz']);
const ALLOWED_PRIVILEGES = new Set([
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'TRUNCATE',
  'REFERENCES',
  'TRIGGER',
]);

function stripLineComments(sql: string): string {
  let out = '';
  let inQuote = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i] ?? '';
    if (ch === "'") {
      if (inQuote && sql[i + 1] === "'") {
        out += "''";
        i++;
        continue;
      }
      inQuote = !inQuote;
      out += ch;
      continue;
    }
    if (!inQuote && ch === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    out += ch;
  }
  if (inQuote) throw new Error('Unterminated single quote in SQL');
  return out;
}

function splitStatements(sql: string): string[] {
  const clean = stripLineComments(sql);
  if (clean.includes('/*') || clean.includes('*/')) {
    throw new Error('Block comments are not allowed');
  }
  if (clean.includes('$')) {
    throw new Error('Dollar quoting is not allowed');
  }
  const parts: string[] = [];
  let current = '';
  let inQuote = false;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i] ?? '';
    if (ch === "'") {
      if (inQuote && clean[i + 1] === "'") {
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

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function sortedSetEquals(actual: readonly string[], expected: readonly string[]): boolean {
  return sameList([...new Set(actual)].sort(), [...expected].sort());
}

function parseTableStatement(statement: string): ParsedTable {
  const header = /^CREATE TABLE (?:IF NOT EXISTS )?([a-z_][a-z0-9_]*)\s*/.exec(statement);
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
  const inlinePks: string[] = [];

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
      const open = body.indexOf('(');
      const pk = extractParenGroup(body, open);
      if (body.slice(pk.end).trim() !== '') throw new Error('Trailing tokens after PRIMARY KEY');
      tablePks.push(parseIdentifierList(pk.inner));
      continue;
    }
    if (body.startsWith('UNIQUE')) {
      const open = body.indexOf('(');
      if (open < 0) throw new Error('Inline column UNIQUE must be on a column');
      const uq = extractParenGroup(body, open);
      if (body.slice(uq.end).trim() !== '') throw new Error('Trailing tokens after UNIQUE');
      uniques.push(parseIdentifierList(uq.inner));
      continue;
    }
    if (body.startsWith('FOREIGN KEY')) {
      let pos = body.indexOf('(');
      const localGroup = extractParenGroup(body, pos);
      pos = localGroup.end;
      while (body[pos] === ' ') pos++;
      const refMatch = /^REFERENCES ([a-z_][a-z0-9_]*)\s*/.exec(body.slice(pos));
      if (!refMatch || refMatch[1] === undefined) throw new Error(`Bad REFERENCES in ${item}`);
      const targetTable = refMatch[1];
      pos += refMatch[0].length;
      pos = body.indexOf('(', pos);
      const targetGroup = extractParenGroup(body, pos);
      const rest = body.slice(targetGroup.end).trim();
      const actionMatch = /^ON DELETE (CASCADE|RESTRICT|SET NULL|SET DEFAULT|NO ACTION)$/.exec(
        rest,
      );
      if (rest !== '' && !actionMatch) throw new Error(`Bad FK tail: ${rest}`);
      foreignKeys.push({
        name: constraintName,
        localColumns: parseIdentifierList(localGroup.inner),
        targetTable,
        targetColumns: parseIdentifierList(targetGroup.inner),
        onDelete: actionMatch ? (actionMatch[1] ?? null) : null,
      });
      continue;
    }
    if (body.startsWith('CHECK')) {
      const open = body.indexOf('(');
      const check = extractParenGroup(body, open);
      if (body.slice(check.end).trim() !== '') throw new Error(`Bad CHECK tail in ${item}`);
      continue;
    }

    const colMatch = /^([a-z_][a-z0-9_]*)\s+([a-z0-9_]+)([\s\S]*)$/.exec(item);
    if (!colMatch || colMatch[1] === undefined || colMatch[2] === undefined) {
      throw new Error(`Unrecognized table body item: ${item}`);
    }
    const name = colMatch[1];
    const type = colMatch[2];
    const rest = colMatch[3] ?? '';
    if (columns.has(name)) throw new Error(`Duplicate column ${name} on ${tableName}`);
    if (!ALLOWED_TYPES.has(type)) throw new Error(`Disallowed column type ${type}`);
    if (/\bREFERENCES\b/.test(rest)) throw new Error(`Inline REFERENCES forbidden: ${item}`);
    if (/CHECK\s*\(/.test(rest)) throw new Error(`Inline CHECK forbidden: ${item}`);
    const primaryKey = /\bPRIMARY KEY\b/.test(rest);
    const unique = /\bUNIQUE\b/.test(rest);
    if (primaryKey) inlinePks.push(name);
    if (unique) uniques.push([name]);
    columns.set(name, {
      name,
      type,
      notNull: /\bNOT NULL\b/.test(rest),
      primaryKey,
      unique,
    });
  }

  if (tablePks.length > 1 || (tablePks.length === 1 && inlinePks.length > 0)) {
    throw new Error(`Multiple primary keys on ${tableName}`);
  }
  return {
    name: tableName,
    columns,
    primaryKey: tablePks[0] ?? inlinePks,
    uniques,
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
  if (prefix[3] === 'SELECT' && withCheck !== null) {
    throw new Error('SELECT policy cannot have WITH CHECK');
  }
  return {
    name: prefix[1],
    table: prefix[2],
    command: prefix[3],
    using: usingGroup.inner,
    withCheck,
  };
}

function parseIndexStatement(statement: string): ParsedIndex {
  const prefix =
    /^CREATE (UNIQUE )?INDEX (?:IF NOT EXISTS )?([a-z_][a-z0-9_]*) ON ([a-z_][a-z0-9_]*)\s*/.exec(
      statement,
    );
  if (!prefix || !prefix[2] || !prefix[3]) throw new Error(`Bad CREATE INDEX: ${statement}`);
  const group = extractParenGroup(statement, prefix[0].length);
  const tail = statement.slice(group.end).trim();
  if (tail !== '' && !tail.startsWith('WHERE ')) throw new Error(`Bad index tail: ${tail}`);
  return {
    name: prefix[2],
    table: prefix[3],
    unique: Boolean(prefix[1]),
    columns: parseIdentifierList(group.inner),
  };
}

function parseGrantStatement(statement: string): ParsedGrant {
  const schemaMatch = /^GRANT ([A-Z, ]+) ON SCHEMA ([a-z_][a-z0-9_]*) TO ([a-z_][a-z0-9_]*)$/.exec(
    statement,
  );
  if (schemaMatch && schemaMatch[1] && schemaMatch[2] && schemaMatch[3]) {
    const privileges = schemaMatch[1].split(',').map((p) => p.trim());
    if (privileges.length !== 1 || privileges[0] !== 'USAGE') {
      throw new Error(`Unsupported schema grant privileges: ${statement}`);
    }
    return { privileges, kind: 'schema', targets: [schemaMatch[2]], role: schemaMatch[3] };
  }
  const tableMatch =
    /^GRANT ([A-Z, ]+) ON (?:TABLE )?([a-z_][a-z0-9_, ]*) TO ([a-z_][a-z0-9_]*)$/.exec(statement);
  if (!tableMatch || !tableMatch[1] || !tableMatch[2] || !tableMatch[3]) {
    throw new Error(`Bad GRANT: ${statement}`);
  }
  const privileges = tableMatch[1].split(',').map((p) => p.trim());
  for (const privilege of privileges) {
    if (!ALLOWED_PRIVILEGES.has(privilege)) throw new Error(`Unknown privilege ${privilege}`);
  }
  const targets = tableMatch[2].split(',').map((t) => t.trim());
  for (const target of targets) {
    if (!IDENTIFIER.test(target)) throw new Error(`Bad grant target ${target}`);
  }
  return { privileges, kind: 'table', targets, role: tableMatch[3] };
}

function parseSql(sql: string): ParsedSchema {
  const schema: ParsedSchema = {
    tables: new Map(),
    policies: [],
    indexes: [],
    rlsEnabled: new Map(),
    rlsForced: new Map(),
    grants: [],
    drops: [],
    policyDrops: [],
    statementCount: 0,
  };
  const statements = splitStatements(sql);
  schema.statementCount = statements.length;

  for (const statement of statements) {
    if (statement.startsWith('CREATE TABLE ')) {
      const table = parseTableStatement(statement);
      if (schema.tables.has(table.name)) throw new Error(`Duplicate table ${table.name}`);
      schema.tables.set(table.name, table);
    } else if (statement.startsWith('CREATE POLICY ')) {
      schema.policies.push(parsePolicyStatement(statement));
    } else if (
      statement.startsWith('CREATE INDEX ') ||
      statement.startsWith('CREATE UNIQUE INDEX ')
    ) {
      schema.indexes.push(parseIndexStatement(statement));
    } else if (statement.startsWith('ALTER TABLE ')) {
      const match = /^ALTER TABLE ([a-z_][a-z0-9_]*) (ENABLE|FORCE) ROW LEVEL SECURITY$/.exec(
        statement,
      );
      if (!match || !match[1] || !match[2]) throw new Error(`Bad ALTER TABLE: ${statement}`);
      const targetMap = match[2] === 'ENABLE' ? schema.rlsEnabled : schema.rlsForced;
      targetMap.set(match[1], (targetMap.get(match[1]) ?? 0) + 1);
    } else if (statement.startsWith('GRANT ')) {
      schema.grants.push(parseGrantStatement(statement));
    } else if (statement.startsWith('DROP POLICY ')) {
      const match = /^DROP POLICY IF EXISTS ([a-z_][a-z0-9_]*) ON ([a-z_][a-z0-9_]*)$/.exec(
        statement,
      );
      if (!match || !match[1] || !match[2]) throw new Error(`Bad DROP POLICY: ${statement}`);
      schema.policyDrops.push({ name: match[1], table: match[2] });
    } else if (statement.startsWith('DROP TABLE ')) {
      const match = /^DROP TABLE IF EXISTS ([a-z_][a-z0-9_]*)$/.exec(statement);
      if (!match || !match[1]) throw new Error(`Bad DROP TABLE: ${statement}`);
      schema.drops.push(match[1]);
    } else {
      throw new Error(`Unsupported statement kind: ${statement}`);
    }
  }
  return schema;
}

const CRUD_PRIVILEGES = ['DELETE', 'INSERT', 'SELECT', 'UPDATE'];

function validateMigrationSchema(upSql: string, downSql: string): void {
  for (const [label, text] of [
    ['up', upSql],
    ['down', downSql],
  ] as const) {
    if (/\bCONCURRENTLY\b/.test(text)) throw new Error(`${label} uses CONCURRENTLY`);
    if (/\bDO\b/.test(text)) throw new Error(`${label} contains DO block`);
  }

  const up = parseSql(upSql);
  const down = parseSql(downSql);

  for (const statement of splitStatements(upSql)) {
    if (
      statement.startsWith('CREATE TABLE IF NOT EXISTS ') &&
      !statement.startsWith('CREATE TABLE IF NOT EXISTS schema_migrations ')
    ) {
      throw new Error(`IF NOT EXISTS forbidden on domain table: ${statement}`);
    }
    if (/^CREATE (?:UNIQUE )?INDEX IF NOT EXISTS /.test(statement)) {
      throw new Error(`IF NOT EXISTS forbidden on domain index: ${statement}`);
    }
  }

  if (!sortedSetEquals([...up.tables.keys()], EXPECTED_TABLES)) {
    throw new Error(`Up table set mismatch: ${[...up.tables.keys()].join(',')}`);
  }
  if (
    down.statementCount !== EXPECTED_TABLES.length + 1 ||
    down.tables.size !== 0 ||
    down.drops.length !== EXPECTED_TABLES.length ||
    !sortedSetEquals(down.drops, EXPECTED_TABLES) ||
    down.policyDrops.length !== 1 ||
    down.policyDrops[0]?.name !== 'tenant_member_visibility' ||
    down.policyDrops[0]?.table !== 'users'
  ) {
    throw new Error('Down drop set mismatch or unexpected statement in down');
  }
  if (downSql.trimStart().startsWith('DROP TABLE')) {
    throw new Error('Cross-table user policy must be dropped before any table');
  }
  if (down.drops[down.drops.length - 1] !== 'schema_migrations') {
    throw new Error('schema_migrations must be dropped last');
  }
  if (/\bCASCADE\b/.test(downSql)) throw new Error('Down contains CASCADE');

  const dropPosition = new Map(down.drops.map((name, index) => [name, index]));

  for (const [tableName, table] of up.tables) {
    const expectedFks = EXPECTED_FOREIGN_KEYS[tableName] ?? [];
    if (table.foreignKeys.length !== expectedFks.length) {
      throw new Error(
        `Foreign key count mismatch on ${tableName}: expected ${expectedFks.length}, got ${table.foreignKeys.length}`,
      );
    }
    for (const want of expectedFks) {
      const actual = table.foreignKeys.find((fk) => fk.name === want.name);
      if (
        !actual ||
        !sameList(actual.localColumns, want.localColumns) ||
        actual.targetTable !== want.targetTable ||
        !sameList(actual.targetColumns, want.targetColumns) ||
        actual.onDelete !== want.onDelete
      ) {
        throw new Error(`Foreign key mismatch on ${tableName}: missing or altered ${want.name}`);
      }
    }
    if (table.primaryKey.length === 0) throw new Error(`Table ${tableName} lacks a primary key`);
    for (const pkCol of table.primaryKey) {
      if (!table.columns.has(pkCol)) throw new Error(`PK column ${pkCol} missing on ${tableName}`);
    }
    for (const fk of table.foreignKeys) {
      const target = up.tables.get(fk.targetTable);
      if (!target) throw new Error(`FK target table missing: ${fk.targetTable}`);
      if (fk.localColumns.some((col) => !table.columns.has(col))) {
        throw new Error(`FK local column missing on ${tableName}`);
      }
      const targetKeyMatches =
        sameList(fk.targetColumns, target.primaryKey) ||
        target.uniques.some((uq) => sameList(fk.targetColumns, uq));
      if (!targetKeyMatches) {
        throw new Error(`FK target columns not PK/UNIQUE: ${tableName} -> ${fk.targetTable}`);
      }
      if (tableName !== fk.targetTable) {
        const childPos = dropPosition.get(tableName);
        const parentPos = dropPosition.get(fk.targetTable);
        if (childPos === undefined || parentPos === undefined || childPos >= parentPos) {
          throw new Error(`Down drop order violates FK ${tableName} -> ${fk.targetTable}`);
        }
      }
    }
  }

  for (const tableName of TENANT_TABLES) {
    const table = up.tables.get(tableName);
    if (!table) throw new Error(`Missing tenant table ${tableName}`);
    const wsColumn = table.columns.get('workspace_id');
    if (!wsColumn || wsColumn.type !== 'uuid' || !wsColumn.notNull) {
      throw new Error(`${tableName} lacks NOT NULL uuid workspace_id`);
    }
    if (!table.primaryKey.includes('workspace_id')) {
      throw new Error(`${tableName} primary key must include workspace_id`);
    }

    for (const fk of table.foreignKeys) {
      const isTenantTarget = (TENANT_TABLES as readonly string[]).includes(fk.targetTable);
      if (isTenantTarget) {
        if (
          fk.localColumns[0] !== 'workspace_id' ||
          fk.targetColumns[0] !== 'workspace_id' ||
          fk.localColumns.length < 2
        ) {
          throw new Error(`Non-composite or misordered tenant FK on ${tableName}`);
        }
      } else {
        const rootAllowed =
          sameList(fk.localColumns, ['workspace_id']) &&
          fk.targetTable === 'workspaces' &&
          sameList(fk.targetColumns, ['id']);
        const userAllowed =
          sameList(fk.localColumns, ['user_id']) &&
          fk.targetTable === 'users' &&
          sameList(fk.targetColumns, ['id']);
        if (!rootAllowed && !userAllowed) {
          throw new Error(`Disallowed single-column FK on ${tableName} -> ${fk.targetTable}`);
        }
      }
    }

    const policies = up.policies.filter((policy) => policy.table === tableName);
    const isolation = policies.find((policy) => policy.name === 'tenant_isolation');
    if (
      policies.length !== 1 ||
      !isolation ||
      isolation.command !== 'ALL' ||
      !isolation.using ||
      !isolation.withCheck
    ) {
      throw new Error(`Table ${tableName} must have exactly the tenant_isolation policy`);
    }
    const using = normalizeSqlExpression(isolation.using);
    const withCheck = normalizeSqlExpression(isolation.withCheck);
    if (using !== TENANT_PREDICATE || withCheck !== TENANT_PREDICATE || using !== withCheck) {
      throw new Error(`Non-canonical policy predicate on ${tableName}`);
    }
  }

  const hasCompositeTenantFk = [...up.tables.values()].some((table) =>
    table.foreignKeys.some(
      (fk) =>
        (TENANT_TABLES as readonly string[]).includes(fk.targetTable) &&
        fk.localColumns.length >= 2 &&
        fk.localColumns[0] === 'workspace_id',
    ),
  );
  if (!hasCompositeTenantFk) throw new Error('No composite tenant FK found');

  for (const rlsTable of [...TENANT_TABLES, 'workspaces', 'users']) {
    if ((up.rlsEnabled.get(rlsTable) ?? 0) !== 1)
      throw new Error(`RLS ENABLE missing once on ${rlsTable}`);
    if ((up.rlsForced.get(rlsTable) ?? 0) !== 1)
      throw new Error(`RLS FORCE missing once on ${rlsTable}`);
  }
  const expectedPolicyCount = TENANT_TABLES.length + 2;
  if (up.policies.length !== expectedPolicyCount) {
    throw new Error(`Expected exactly ${expectedPolicyCount} policies, got ${up.policies.length}`);
  }
  if (
    (up.rlsEnabled.get('schema_migrations') ?? 0) !== 0 ||
    (up.rlsForced.get('schema_migrations') ?? 0) !== 0 ||
    up.policies.some((policy) => policy.table === 'schema_migrations')
  ) {
    throw new Error('schema_migrations must not have RLS or policies');
  }

  const workspacesPolicies = up.policies.filter((policy) => policy.table === 'workspaces');
  const workspacesPolicy = workspacesPolicies.find((policy) => policy.name === 'tenant_isolation');
  if (
    workspacesPolicies.length !== 1 ||
    !workspacesPolicy ||
    workspacesPolicy.name !== 'tenant_isolation' ||
    workspacesPolicy.command !== 'ALL' ||
    !workspacesPolicy.using ||
    !workspacesPolicy.withCheck ||
    normalizeSqlExpression(workspacesPolicy.using) !== ROOT_PREDICATE ||
    normalizeSqlExpression(workspacesPolicy.withCheck) !== ROOT_PREDICATE
  ) {
    throw new Error('Bad workspaces policy');
  }

  const usersPolicies = up.policies.filter((policy) => policy.table === 'users');
  const usersPolicy = usersPolicies.find((policy) => policy.name === 'tenant_member_visibility');
  if (
    usersPolicies.length !== 1 ||
    !usersPolicy ||
    usersPolicy.command !== 'SELECT' ||
    usersPolicy.withCheck !== null ||
    !usersPolicy.using ||
    normalizeSqlExpression(usersPolicy.using) !== USERS_PREDICATE
  ) {
    throw new Error('Bad users policy shape');
  }

  const tablePrivileges = new Map<string, Set<string>>();
  let schemaUsageGranted = false;
  for (const grant of up.grants) {
    if (grant.role !== 'notnote_app') throw new Error(`Unexpected grant role ${grant.role}`);
    if (grant.kind === 'schema') {
      if (grant.targets[0] === 'public' && grant.privileges[0] === 'USAGE')
        schemaUsageGranted = true;
      continue;
    }
    for (const target of grant.targets) {
      const bucket = tablePrivileges.get(target) ?? new Set<string>();
      for (const privilege of grant.privileges) bucket.add(privilege);
      tablePrivileges.set(target, bucket);
    }
  }
  if (!schemaUsageGranted) throw new Error('Missing USAGE ON SCHEMA public grant');
  for (const tableName of ['workspaces', ...TENANT_TABLES]) {
    const privileges = [...(tablePrivileges.get(tableName) ?? [])].sort();
    if (!sameList(privileges, CRUD_PRIVILEGES)) {
      throw new Error(`Bad privileges on ${tableName}: ${privileges.join(',')}`);
    }
  }
  if (!sameList([...(tablePrivileges.get('users') ?? [])].sort(), ['SELECT'])) {
    throw new Error('users must grant SELECT only');
  }
  if (tablePrivileges.has('schema_migrations')) {
    throw new Error('schema_migrations must not have table grants');
  }

  const indexNames = new Set<string>();
  for (const index of up.indexes) {
    if (indexNames.has(index.name)) throw new Error(`Duplicate index name ${index.name}`);
    indexNames.add(index.name);
    const table = up.tables.get(index.table);
    if (!table) throw new Error(`Index ${index.name} on unknown table ${index.table}`);
    for (const col of index.columns) {
      if (!table.columns.has(col))
        throw new Error(`Index ${index.name} references missing column ${col}`);
    }
  }
}

function replaceOnceOrThrow(
  sql: string,
  needle: string,
  replacement: string,
  expectedCount = 1,
): string {
  const count = sql.split(needle).length - 1;
  if (count !== expectedCount) {
    throw new Error(`Expected ${expectedCount} occurrence(s) of needle, found ${count}: ${needle}`);
  }
  return sql.split(needle).join(replacement);
}

async function expectMigrationCode(promise: Promise<unknown>, code: string): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(NotNoteError);
  expect((caught as NotNoteError).code).toBe(code);
}

const migrationsDir = fileURLToPath(new URL('../migrations/', import.meta.url));

async function readRealPair(): Promise<{ upSql: string; downSql: string }> {
  return {
    upSql: await readFile(join(migrationsDir, '0001_schema_v0.up.sql'), 'utf8'),
    downSql: await readFile(join(migrationsDir, '0001_schema_v0.down.sql'), 'utf8'),
  };
}

describe('migration SQL parsing and schema invariants', () => {
  it('pairs and loads the real migration files and keeps 0001 schema v0 invariants', async () => {
    const sqlFiles = (await readdir(migrationsDir)).filter((file) => file.endsWith('.sql'));
    expect(sqlFiles.sort()).toEqual([
      '0001_schema_v0.down.sql',
      '0001_schema_v0.up.sql',
      '0002_doc_updates.down.sql',
      '0002_doc_updates.up.sql',
      '0003_page_features.down.sql',
      '0003_page_features.up.sql',
      '0004_comments.down.sql',
      '0004_comments.up.sql',
      '0005_files.down.sql',
      '0005_files.up.sql',
      '0006_page_search.down.sql',
      '0006_page_search.up.sql',
      '0007_database_parent.down.sql',
      '0007_database_parent.up.sql',
      '0008_group_members.down.sql',
      '0008_group_members.up.sql',
      '0009_api_tokens.down.sql',
      '0009_api_tokens.up.sql',
      '0010_page_versions.down.sql',
      '0010_page_versions.up.sql',
    ]);
    expect(parseMigrationFileNames(sqlFiles)).toEqual([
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
    const loaded = await loadMigrations();
    expect(loaded.map((migration) => migration.version)).toEqual([
      '0001',
      '0002',
      '0003',
      '0004',
      '0005',
      '0006',
      '0007',
      '0008',
      '0009',
      '0010',
    ]);
    expect(loaded[0]?.name).toBe('0001_schema_v0');
    expect(loaded[1]?.name).toBe('0002_doc_updates');
    expect(loaded[0]?.upSql).toContain('CREATE TABLE workspaces');
    expect(loaded[0]?.upSql).toContain('CREATE TABLE IF NOT EXISTS schema_migrations');
    expect(loaded[0]?.upSql).not.toContain('INDEX IF NOT EXISTS');
    expect(loaded[0]?.downSql).toContain('DROP TABLE IF EXISTS workspaces;');
    expect(() =>
      validateMigrationSchema(loaded[0]?.upSql ?? '', loaded[0]?.downSql ?? ''),
    ).not.toThrow();
  });

  it('sorts unsorted filenames without mutating input and ignores non-SQL entries', () => {
    const input = [
      '0002_second.up.sql',
      'notes.txt',
      '0001_first.down.sql',
      '0002_second.down.sql',
      '0001_first.up.sql',
    ];
    const snapshot = [...input];
    expect(parseMigrationFileNames(input)).toEqual([
      { version: '0001', name: '0001_first' },
      { version: '0002', name: '0002_second' },
    ]);
    expect(input).toEqual(snapshot);
  });

  it('rejects malformed, orphan, and duplicate-version filenames with specific codes', async () => {
    await expectMigrationCode(
      (async () => parseMigrationFileNames(['1_schema.up.sql']))(),
      'invalid_migration_file',
    );
    await expectMigrationCode(
      (async () => parseMigrationFileNames(['0001_Schema.up.sql']))(),
      'invalid_migration_file',
    );
    await expectMigrationCode(
      (async () => parseMigrationFileNames(['0001_a-b.up.sql']))(),
      'invalid_migration_file',
    );
    await expectMigrationCode(
      (async () => parseMigrationFileNames(['0001_a.up.sql']))(),
      'migration_pair_mismatch',
    );
    await expectMigrationCode(
      (async () => parseMigrationFileNames(['0001_a.down.sql']))(),
      'migration_pair_mismatch',
    );
    await expectMigrationCode(
      (async () =>
        parseMigrationFileNames([
          '0001_a.up.sql',
          '0001_a.down.sql',
          '0001_b.up.sql',
          '0001_b.down.sql',
        ]))(),
      'duplicate_migration_version',
    );
  });

  it('loads from an explicit migrationsDir and rejects bad injected options before connecting', async () => {
    const packageDir = fileURLToPath(new URL('../', import.meta.url));
    const tempDir = await mkdtemp(join(packageDir, '.tmp-migrations-'));
    try {
      const { upSql, downSql } = await readRealPair();
      await writeFile(join(tempDir, '0001_schema_v0.up.sql'), upSql, 'utf8');
      await writeFile(join(tempDir, 'README.txt'), 'ignored', 'utf8');
      await expectMigrationCode(loadMigrations(tempDir), 'migration_pair_mismatch');
      await writeFile(join(tempDir, '0001_schema_v0.down.sql'), downSql, 'utf8');
      await writeFile(join(tempDir, '0002_extra.up.sql'), 'SELECT 2;', 'utf8');
      await writeFile(join(tempDir, '0002_extra.down.sql'), 'SELECT 1;', 'utf8');
      const loaded = await loadMigrations(tempDir);
      expect(loaded.map((migration) => migration.version)).toEqual(['0001', '0002']);
      expect(loaded[0]?.upSql).toBe(upSql);
      expect(loaded[0]?.downSql).toBe(downSql);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('rejects weakened fixtures across columns, FKs, RLS, policies, grants, and down drops', async () => {
    const { upSql, downSql } = await readRealPair();
    const pagesPolicyLine = `CREATE POLICY tenant_isolation ON pages FOR ALL USING (${TENANT_PREDICATE}) WITH CHECK (${TENANT_PREDICATE})`;
    const rawPredicate = "workspace_id = current_setting('app.workspace_id', true)::uuid";

    const mutations: ReadonlyArray<{ name: string; up: string; down: string }> = [
      {
        name: 'drop workspace_id from blocks',
        up: replaceOnceOrThrow(
          upSql,
          '  workspace_id uuid NOT NULL,\n  id uuid NOT NULL DEFAULT gen_random_uuid(),\n  page_id uuid NOT NULL,',
          '  id uuid NOT NULL DEFAULT gen_random_uuid(),\n  page_id uuid NOT NULL,',
        ),
        down: downSql,
      },
      {
        name: 'weaken tenant FK to single column with unique (id) target PK',
        up: replaceOnceOrThrow(
          replaceOnceOrThrow(
            upSql,
            'CONSTRAINT blocks_page_fk FOREIGN KEY (workspace_id, page_id) REFERENCES pages (workspace_id, id)',
            'CONSTRAINT blocks_page_fk FOREIGN KEY (page_id) REFERENCES pages (id)',
          ),
          'CONSTRAINT pages_pkey PRIMARY KEY (workspace_id, id)',
          'CONSTRAINT pages_pkey PRIMARY KEY (id)',
        ),
        down: downSql,
      },
      {
        name: 'reorder workspace_id out of first position in FK',
        up: replaceOnceOrThrow(
          upSql,
          'CONSTRAINT blocks_page_fk FOREIGN KEY (workspace_id, page_id) REFERENCES pages (workspace_id, id)',
          'CONSTRAINT blocks_page_fk FOREIGN KEY (page_id, workspace_id) REFERENCES pages (id, workspace_id)',
        ),
        down: downSql,
      },
      {
        name: 'remove FORCE RLS on grants',
        up: replaceOnceOrThrow(upSql, 'ALTER TABLE grants FORCE ROW LEVEL SECURITY;', ''),
        down: downSql,
      },
      {
        name: 'remove ENABLE RLS on blocks',
        up: replaceOnceOrThrow(upSql, 'ALTER TABLE blocks ENABLE ROW LEVEL SECURITY;', ''),
        down: downSql,
      },
      {
        name: 'remove pages tenant policy',
        up: replaceOnceOrThrow(upSql, pagesPolicyLine, ''),
        down: downSql,
      },
      {
        name: 'strip WITH CHECK from pages policy',
        up: replaceOnceOrThrow(
          upSql,
          pagesPolicyLine,
          `CREATE POLICY tenant_isolation ON pages FOR ALL USING (${TENANT_PREDICATE})`,
        ),
        down: downSql,
      },
      {
        name: 'change GUC name in pages policy',
        up: replaceOnceOrThrow(
          upSql,
          pagesPolicyLine,
          `CREATE POLICY tenant_isolation ON pages FOR ALL USING (workspace_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (workspace_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)`,
        ),
        down: downSql,
      },
      {
        name: 'USING true on pages policy',
        up: replaceOnceOrThrow(
          upSql,
          pagesPolicyLine,
          `CREATE POLICY tenant_isolation ON pages FOR ALL USING (true) WITH CHECK (${TENANT_PREDICATE})`,
        ),
        down: downSql,
      },
      {
        name: 'missing NULLIF in pages policy',
        up: replaceOnceOrThrow(
          upSql,
          pagesPolicyLine,
          `CREATE POLICY tenant_isolation ON pages FOR ALL USING (${rawPredicate}) WITH CHECK (${rawPredicate})`,
        ),
        down: downSql,
      },
      {
        name: 'add TRUNCATE privilege to blocks grant',
        up: replaceOnceOrThrow(
          upSql,
          'GRANT SELECT, INSERT, UPDATE, DELETE ON blocks TO notnote_app;',
          'GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON blocks TO notnote_app;',
        ),
        down: downSql,
      },
      {
        name: 'grant SELECT on schema_migrations',
        up: `${upSql}\nGRANT SELECT ON schema_migrations TO notnote_app;\n`,
        down: downSql,
      },
      {
        name: 'missing DROP in down',
        up: upSql,
        down: replaceOnceOrThrow(downSql, 'DROP TABLE IF EXISTS blocks;', ''),
      },
      {
        name: 'CASCADE in down',
        up: upSql,
        down: replaceOnceOrThrow(
          downSql,
          'DROP TABLE IF EXISTS blocks;',
          'DROP TABLE IF EXISTS blocks CASCADE;',
        ),
      },
      {
        name: 'child dropped after parent in down',
        up: upSql,
        down: replaceOnceOrThrow(
          replaceOnceOrThrow(
            downSql,
            'DROP TABLE IF EXISTS blocks;',
            'DROP TABLE IF EXISTS __swap_marker;',
          ),
          'DROP TABLE IF EXISTS pages;',
          'DROP TABLE IF EXISTS blocks;',
        ).replace('DROP TABLE IF EXISTS __swap_marker;', 'DROP TABLE IF EXISTS pages;'),
      },
      {
        name: 'embedded COMMIT in migration SQL',
        up: `${upSql}\nCOMMIT;\n`,
        down: downSql,
      },
      {
        name: 'CONCURRENTLY index in up SQL',
        up: `${upSql}\nCREATE INDEX CONCURRENTLY bad_idx ON pages (id);\n`,
        down: downSql,
      },
      {
        name: 'remove blocks_page_fk tenant foreign key',
        up: replaceOnceOrThrow(
          upSql,
          '  CONSTRAINT blocks_page_fk FOREIGN KEY (workspace_id, page_id) REFERENCES pages (workspace_id, id) ON DELETE CASCADE,\n',
          '',
        ),
        down: downSql,
      },
      {
        name: 'remove pages_parent_fk self foreign key',
        up: replaceOnceOrThrow(
          upSql,
          ',\n  CONSTRAINT pages_parent_fk FOREIGN KEY (workspace_id, parent_id) REFERENCES pages (workspace_id, id) ON DELETE RESTRICT',
          '',
        ),
        down: downSql,
      },
      {
        name: 'remove memberships_user_fk user foreign key',
        up: replaceOnceOrThrow(
          upSql,
          ',\n  CONSTRAINT memberships_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE',
          '',
        ),
        down: downSql,
      },
      {
        name: 'add permissive leak policy on pages',
        up: `${upSql}\nCREATE POLICY leak ON pages FOR ALL USING (true) WITH CHECK (true);\n`,
        down: downSql,
      },
      {
        name: 'add permissive policy on users',
        up: `${upSql}\nCREATE POLICY leak_users ON users FOR SELECT USING (true);\n`,
        down: downSql,
      },
      {
        name: 'down drops tenant_member_visibility on wrong table',
        up: upSql,
        down: replaceOnceOrThrow(
          downSql,
          'DROP POLICY IF EXISTS tenant_member_visibility ON users;',
          'DROP POLICY IF EXISTS tenant_member_visibility ON pages;',
        ),
      },
      {
        name: 'IF NOT EXISTS on domain table workspaces',
        up: replaceOnceOrThrow(
          upSql,
          'CREATE TABLE workspaces (',
          'CREATE TABLE IF NOT EXISTS workspaces (',
        ),
        down: downSql,
      },
      {
        name: 'IF NOT EXISTS on domain index',
        up: replaceOnceOrThrow(
          upSql,
          'CREATE INDEX pages_parent_idx ON pages',
          'CREATE INDEX IF NOT EXISTS pages_parent_idx ON pages',
        ),
        down: downSql,
      },
    ];

    for (const mutation of mutations) {
      expect(
        () => validateMigrationSchema(mutation.up, mutation.down),
        `mutation should fail: ${mutation.name}`,
      ).toThrow();
    }
  });

  it('keeps SCHEMA_MIGRATIONS_TABLE_SQL identical in shape to up SQL ledger table', () => {
    const bootstrap = parseSql(SCHEMA_MIGRATIONS_TABLE_SQL);
    const ledger = bootstrap.tables.get('schema_migrations');
    expect(ledger).toBeDefined();
    expect([...(ledger?.columns.keys() ?? [])]).toEqual(['version']);
    expect(ledger?.primaryKey).toEqual(['version']);
    expect(ledger?.foreignKeys).toEqual([]);
    expect(ledger?.columns.get('version')?.type).toBe('text');
    expect(ledger?.columns.get('version')?.primaryKey).toBe(true);
  });
});
