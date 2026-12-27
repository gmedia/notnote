import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import type { Server } from 'node:http';
import type { AccessLevel } from '@notnote/permissions';
import { NotNoteError } from '@notnote/shared';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createInMemoryWorkspacePageStore } from '../src/in-memory-store';
import type { PageDto, WorkspacePageStore } from '../src/repository';
import {
  ADMIN_PAGE_WORKSPACE_SQL,
  ADMIN_WORKSPACES_FOR_USER_SQL,
  ALL_PAGES_SQL,
  CHILD_PAGE_SQL,
  CHAIN_GRANTS_CTE_SQL,
  createPostgresWorkspacePageStore,
  DELETE_ANCESTORS_SQL,
  DELETE_PAGE_SQL,
  INSERT_ANCESTOR_SQL,
  INSERT_MEMBERSHIP_SQL,
  INSERT_PAGE_SQL,
  INSERT_WORKSPACE_SQL,
  LOCK_WORKSPACE_SQL,
  MEMBERSHIP_SQL,
  PAGE_ID_SQL,
  PROVISION_USER_SQL,
  UPDATE_PAGE_SQL,
  UPSERT_PAGE_GRANT_SQL,
  WORKSPACE_BY_ID_SQL,
  WORKSPACE_USER_GRANTS_SQL,
} from '../src/postgres-store';
import { createApiServer, runServer } from '../src/server';

const SET_WORKSPACE_SQL = "SELECT set_config('app.workspace_id', $1, true)";
const BASE_TIME = Date.parse('2026-04-01T00:00:00.000Z');

const U_M = '11111111-1111-4111-8111-111111111111';
const U_B = '22222222-2222-4222-8222-222222222222';
const U_C = '33333333-3333-4333-8333-333333333333';
const U_GHOST = '99999999-9999-4999-8999-999999999999';

const WS_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const WS_B = 'bbbbbbbb-0000-4000-8000-000000000002';

const P_ROOT = '10000000-0000-4000-8000-000000000001';
const P_C = '10000000-0000-4000-8000-000000000002';
const P_G = '10000000-0000-4000-8000-000000000003';
const P_H = '10000000-0000-4000-8000-000000000004';
const P_S = '10000000-0000-4000-8000-000000000005';
const P_L = '10000000-0000-4000-8000-000000000006';
const P_READ = '10000000-0000-4000-8000-000000000007';
const P_READ_CHILD = '10000000-0000-4000-8000-000000000008';
const P_D = '10000000-0000-4000-8000-000000000009';

class FakePgError extends Error {
  readonly code: string;
  readonly constraint: string | undefined;

  constructor(code: string, constraint?: string) {
    super(`Simulated PostgreSQL error ${code}`);
    this.name = 'FakePgError';
    this.code = code;
    this.constraint = constraint;
  }
}

interface FakeWorkspace {
  id: string;
  name: string;
  slug: string;
  created_at: Date;
}

interface FakeMembership {
  workspace_id: string;
  user_id: string;
}

interface FakePage {
  workspace_id: string;
  id: string;
  title: string;
  parent_id: string | null;
  kind: string;
  created_at: Date;
}

interface FakeAncestor {
  workspace_id: string;
  page_id: string;
  ancestor_id: string;
  depth: number;
}

interface FakeGrant {
  id: string;
  workspace_id: string;
  page_id: string | null;
  database_id: string | null;
  user_id: string;
  level: string;
  updated_at: Date;
}

interface FakeState {
  workspaces: FakeWorkspace[];
  memberships: FakeMembership[];
  usersIds: Set<string>;
  pages: FakePage[];
  pageAncestors: FakeAncestor[];
  grants: FakeGrant[];
  clockTick: number;
}

interface QueryEvent {
  readonly sql: string;
  readonly params: readonly unknown[];
}

interface CheckoutRecord {
  readonly id: number;
  readonly queries: QueryEvent[];
  releases: number;
  destroy: boolean | undefined;
  committed: boolean;
  rolledBack: boolean;
}

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

const LEGACY_DOMAIN_LIST = [
  MEMBERSHIP_SQL,
  WORKSPACE_BY_ID_SQL,
  LOCK_WORKSPACE_SQL,
  INSERT_WORKSPACE_SQL,
  INSERT_MEMBERSHIP_SQL,
  ALL_PAGES_SQL,
  PAGE_ID_SQL,
  CHILD_PAGE_SQL,
  INSERT_PAGE_SQL,
  UPDATE_PAGE_SQL,
  DELETE_PAGE_SQL,
  INSERT_ANCESTOR_SQL,
  DELETE_ANCESTORS_SQL,
].map(normalizeSql);

const LEGACY_DOMAIN_SET = new Set(LEGACY_DOMAIN_LIST);

const GRANT_SQL_LIST = [CHAIN_GRANTS_CTE_SQL, WORKSPACE_USER_GRANTS_SQL, UPSERT_PAGE_GRANT_SQL].map(
  normalizeSql,
);

const ALL_DOMAIN_SET = new Set([...LEGACY_DOMAIN_LIST, ...GRANT_SQL_LIST]);

const ADMIN_SQL_SET = new Set(
  [PROVISION_USER_SQL, ADMIN_WORKSPACES_FOR_USER_SQL, ADMIN_PAGE_WORKSPACE_SQL].map(normalizeSql),
);

function cloneState(state: FakeState): FakeState {
  return structuredClone(state);
}

function restoreState(target: FakeState, source: FakeState): void {
  target.workspaces = source.workspaces;
  target.memberships = source.memberships;
  target.usersIds = source.usersIds;
  target.pages = source.pages;
  target.pageAncestors = source.pageAncestors;
  target.grants = source.grants;
  target.clockTick = source.clockTick;
}

class FakePool extends EventEmitter {
  state: FakeState;
  readonly checkouts: CheckoutRecord[] = [];
  readonly adminQueries: QueryEvent[] = [];
  poolQueryCalls = 0;
  adminConnectCalls = 0;
  endCalls = 0;
  readonly strictLegacy: boolean;
  readonly mode: 'rls' | 'admin';
  private nextCheckoutId = 1;

  constructor(
    initial?: Partial<FakeState>,
    options: { strictLegacy?: boolean; mode?: 'rls' | 'admin' } = {},
  ) {
    super();
    this.strictLegacy = options.strictLegacy ?? false;
    this.mode = options.mode ?? 'rls';
    this.state = {
      workspaces: initial?.workspaces ?? [],
      memberships: initial?.memberships ?? [],
      usersIds: initial?.usersIds ?? new Set<string>([U_M, U_B, U_C, U_GHOST]),
      pages: initial?.pages ?? [],
      pageAncestors: initial?.pageAncestors ?? [],
      grants: initial?.grants ?? [],
      clockTick: initial?.clockTick ?? 1,
    };
  }

  shareStateFrom(other: FakePool): void {
    this.state = other.state;
  }

  asPool(): Pool {
    return this as unknown as Pool;
  }

  async connect() {
    if (this.mode === 'admin') {
      this.adminConnectCalls += 1;
      throw new Error('adminPool must only run single parameterized query calls');
    }
    return this.createClient();
  }

  async query(sqlInput: string, paramsInput?: unknown[]) {
    if (this.mode === 'admin') {
      return this.runAdminQuery(sqlInput, paramsInput ?? []);
    }
    this.poolQueryCalls += 1;
    throw new Error('pool.query() must never be used on RLS pool');
  }

  async end(): Promise<void> {
    this.endCalls += 1;
  }

  runAdminQuery(sqlInput: string, params: readonly unknown[]) {
    const sql = normalizeSql(sqlInput);
    this.adminQueries.push({ sql, params: [...params] });
    if (!ADMIN_SQL_SET.has(sql)) {
      throw new Error(`Disallowed SQL on adminPool: ${sql}`);
    }
    const p0 = params[0] === undefined ? '' : String(params[0]).toLowerCase();
    const state = this.state;
    if (sql === normalizeSql(PROVISION_USER_SQL)) {
      state.usersIds.add(p0);
      return { rows: [], rowCount: 1 };
    }
    if (sql === normalizeSql(ADMIN_WORKSPACES_FOR_USER_SQL)) {
      const rows = state.memberships
        .filter((m) => m.user_id === p0)
        .flatMap((m) => {
          const ws = state.workspaces.find((w) => w.id === m.workspace_id);
          return ws ? [{ id: ws.id, name: ws.name, slug: ws.slug }] : [];
        })
        .sort((a, b) => a.id.localeCompare(b.id));
      return { rows, rowCount: rows.length };
    }
    if (sql === normalizeSql(ADMIN_PAGE_WORKSPACE_SQL)) {
      const rows = state.pages
        .filter((page) => page.id === p0)
        .map((page) => ({ workspace_id: page.workspace_id }))
        .sort((a, b) => a.workspace_id.localeCompare(b.workspace_id));
      return { rows, rowCount: rows.length };
    }
    throw new Error(`Unhandled admin SQL: ${sql}`);
  }

  private createClient() {
    const record: CheckoutRecord = {
      id: this.nextCheckoutId++,
      queries: [],
      releases: 0,
      destroy: undefined,
      committed: false,
      rolledBack: false,
    };
    this.checkouts.push(record);
    let guc: string | null = null;
    let snapshot: FakeState | null = null;
    const state = this.state;
    const self = this;

    return {
      async query(sqlInput: string, paramsInput?: unknown[]) {
        const sql = normalizeSql(sqlInput);
        const params = paramsInput ?? [];
        record.queries.push({ sql, params });

        if (sql === 'BEGIN') {
          snapshot = cloneState(state);
          return { rows: [], rowCount: 0 };
        }
        if (sql === SET_WORKSPACE_SQL) {
          if (params[0] === undefined) {
            throw new Error('bad set_config params');
          }
          guc = String(params[0]).toLowerCase();
          return { rows: [{ set_config: guc }], rowCount: 1 };
        }
        if (sql === 'COMMIT') {
          snapshot = null;
          guc = '';
          record.committed = true;
          return { rows: [], rowCount: 0 };
        }
        if (sql === 'ROLLBACK') {
          if (snapshot !== null) {
            restoreState(state, cloneState(snapshot));
          }
          snapshot = null;
          guc = '';
          record.rolledBack = true;
          return { rows: [], rowCount: 0 };
        }

        if (self.strictLegacy && !LEGACY_DOMAIN_SET.has(sql)) {
          throw new Error(`Strict legacy fake received non-legacy SQL: ${sql}`);
        }
        if (!ALL_DOMAIN_SET.has(sql)) {
          throw new Error(`Unexpected SQL in FakePool: ${sql}`);
        }
        if (guc === null) {
          throw new Error('Domain SQL executed without workspace GUC');
        }

        const p0 = params[0] === undefined ? '' : String(params[0]).toLowerCase();
        const p1 = params[1] === undefined ? '' : String(params[1]).toLowerCase();
        const p2 = params[2] === undefined ? '' : String(params[2]).toLowerCase();
        const p3 = params[3] === undefined || params[3] === null ? null : String(params[3]);

        switch (sql) {
          case normalizeSql(MEMBERSHIP_SQL): {
            const found = state.memberships.filter(
              (m) => m.workspace_id === p0 && m.user_id === p1 && m.workspace_id === guc,
            );
            return { rows: found.map(() => ({ one: 1 })), rowCount: found.length };
          }
          case normalizeSql(WORKSPACE_BY_ID_SQL): {
            const rows = state.workspaces
              .filter((w) => w.id === p0 && w.id === guc)
              .map((w) => ({
                id: w.id,
                name: w.name,
                slug: w.slug,
                created_at: w.created_at,
              }));
            return { rows, rowCount: rows.length };
          }
          case normalizeSql(LOCK_WORKSPACE_SQL): {
            const rows = state.workspaces
              .filter((w) => w.id === p0 && w.id === guc)
              .map((w) => ({ id: w.id }));
            return { rows, rowCount: rows.length };
          }
          case normalizeSql(INSERT_WORKSPACE_SQL): {
            if (p0 !== guc) {
              throw new FakePgError('42501', 'tenant_isolation');
            }
            const row: FakeWorkspace = {
              id: p0,
              name: String(params[1]),
              slug: String(params[2]),
              created_at: new Date(BASE_TIME + state.clockTick++ * 1000),
            };
            state.workspaces.push(row);
            return {
              rows: [{ id: row.id, name: row.name, slug: row.slug, created_at: row.created_at }],
              rowCount: 1,
            };
          }
          case normalizeSql(INSERT_MEMBERSHIP_SQL): {
            if (p0 !== guc || !state.workspaces.some((w) => w.id === p0)) {
              throw new FakePgError('23503', 'memberships_workspace_fk');
            }
            if (!state.usersIds.has(p1)) {
              throw new FakePgError('23503', 'memberships_user_fk');
            }
            state.memberships.push({ workspace_id: p0, user_id: p1 });
            return { rows: [], rowCount: 1 };
          }
          case normalizeSql(ALL_PAGES_SQL): {
            const rows = state.pages
              .filter((page) => page.workspace_id === p0 && page.workspace_id === guc)
              .slice()
              .sort(
                (a, b) =>
                  a.created_at.getTime() - b.created_at.getTime() || a.id.localeCompare(b.id),
              )
              .map((page) => ({
                id: page.id,
                title: page.title,
                parent_id: page.parent_id,
                kind: page.kind,
              }));
            return { rows, rowCount: rows.length };
          }
          case normalizeSql(PAGE_ID_SQL): {
            const rows = state.pages
              .filter(
                (page) => page.workspace_id === p0 && page.id === p1 && page.workspace_id === guc,
              )
              .map((page) => ({ id: page.id }));
            return { rows, rowCount: rows.length };
          }
          case normalizeSql(CHILD_PAGE_SQL): {
            const rows = state.pages
              .filter(
                (page) =>
                  page.workspace_id === p0 && page.parent_id === p1 && page.workspace_id === guc,
              )
              .slice(0, 1)
              .map((page) => ({ id: page.id }));
            return { rows, rowCount: rows.length };
          }
          case normalizeSql(INSERT_PAGE_SQL): {
            if (p0 !== guc) {
              throw new FakePgError('42501', 'tenant_isolation');
            }
            if (!state.workspaces.some((w) => w.id === p0)) {
              throw new FakePgError('23503', 'pages_workspace_fk');
            }
            if (
              p3 !== null &&
              !state.pages.some((page) => page.workspace_id === p0 && page.id === p3)
            ) {
              throw new FakePgError('23503', 'pages_parent_fk');
            }
            if (p3 !== null && p3 === p1) {
              throw new FakePgError('23514', 'pages_parent_not_self_check');
            }
            const row: FakePage = {
              workspace_id: p0,
              id: p1,
              title: String(params[2]),
              parent_id: p3,
              kind: 'page',
              created_at: new Date(BASE_TIME + state.clockTick++ * 1000),
            };
            state.pages.push(row);
            return {
              rows: [{ id: row.id, title: row.title, parent_id: row.parent_id, kind: row.kind }],
              rowCount: 1,
            };
          }
          case normalizeSql(UPDATE_PAGE_SQL): {
            const page = state.pages.find(
              (candidate) =>
                candidate.workspace_id === p0 &&
                candidate.id === p1 &&
                candidate.workspace_id === guc,
            );
            if (!page) {
              return { rows: [], rowCount: 0 };
            }
            if (
              p3 !== null &&
              !state.pages.some((parent) => parent.workspace_id === p0 && parent.id === p3)
            ) {
              throw new FakePgError('23503', 'pages_parent_fk');
            }
            if (p3 !== null && p3 === p1) {
              throw new FakePgError('23514', 'pages_parent_not_self_check');
            }
            page.title = String(params[2]);
            page.parent_id = p3;
            return {
              rows: [
                { id: page.id, title: page.title, parent_id: page.parent_id, kind: page.kind },
              ],
              rowCount: 1,
            };
          }
          case normalizeSql(DELETE_PAGE_SQL): {
            if (
              state.pages.some(
                (candidate) => candidate.workspace_id === p0 && candidate.parent_id === p1,
              )
            ) {
              throw new FakePgError('23001', 'pages_parent_fk');
            }
            state.pages = state.pages.filter(
              (candidate) => !(candidate.workspace_id === p0 && candidate.id === p1),
            );
            state.pageAncestors = state.pageAncestors.filter(
              (anc) => !(anc.workspace_id === p0 && (anc.page_id === p1 || anc.ancestor_id === p1)),
            );
            state.grants = state.grants.filter(
              (grant) => !(grant.workspace_id === p0 && grant.page_id === p1),
            );
            return { rows: [], rowCount: 1 };
          }
          case normalizeSql(INSERT_ANCESTOR_SQL): {
            const depth = Number(params[3]);
            state.pageAncestors.push({
              workspace_id: p0,
              page_id: p1,
              ancestor_id: p2,
              depth,
            });
            return { rows: [], rowCount: 1 };
          }
          case normalizeSql(DELETE_ANCESTORS_SQL): {
            state.pageAncestors = state.pageAncestors.filter(
              (anc) => !(anc.workspace_id === p0 && anc.page_id === p1),
            );
            return { rows: [], rowCount: 1 };
          }
          case normalizeSql(CHAIN_GRANTS_CTE_SQL): {
            if (p0 !== guc) {
              return { rows: [], rowCount: 0 };
            }
            const chain: { id: string; depth: number }[] = [];
            const visited = new Set<string>();
            let current: string | null = p1;
            while (current !== null && !visited.has(current)) {
              visited.add(current);
              const page = state.pages.find(
                (candidate) =>
                  candidate.workspace_id === p0 &&
                  candidate.id === current &&
                  candidate.workspace_id === guc,
              );
              if (page === undefined) {
                break;
              }
              chain.push({ id: page.id, depth: chain.length });
              current = page.parent_id;
            }
            const rows = chain.map((entry) => {
              const grant = state.grants.find(
                (g) =>
                  g.workspace_id === p0 &&
                  g.page_id === entry.id &&
                  g.user_id === p2 &&
                  g.page_id !== null &&
                  g.workspace_id === guc,
              );
              return {
                page_id: entry.id,
                depth: entry.depth,
                level: grant === undefined ? null : grant.level,
              };
            });
            return { rows, rowCount: rows.length };
          }
          case normalizeSql(WORKSPACE_USER_GRANTS_SQL): {
            if (p0 !== guc) {
              return { rows: [], rowCount: 0 };
            }
            const rows = state.grants
              .filter(
                (g) =>
                  g.workspace_id === p0 &&
                  g.user_id === p1 &&
                  g.page_id !== null &&
                  g.database_id === null &&
                  g.workspace_id === guc,
              )
              .map((g) => ({ page_id: g.page_id, level: g.level }));
            return { rows, rowCount: rows.length };
          }
          case normalizeSql(UPSERT_PAGE_GRANT_SQL): {
            if (p0 !== guc) {
              throw new FakePgError('42501', 'tenant_isolation');
            }
            if (!state.pages.some((page) => page.workspace_id === p0 && page.id === p1)) {
              throw new FakePgError('23503', 'grants_page_fk');
            }
            if (!state.usersIds.has(p2)) {
              throw new FakePgError('23503', 'grants_user_fk');
            }
            if (p3 === null) {
              throw new Error('Missing grant level param');
            }
            const updatedAt = new Date(BASE_TIME + state.clockTick++ * 1000);
            const existing = state.grants.find(
              (g) => g.workspace_id === p0 && g.page_id === p1 && g.user_id === p2,
            );
            if (existing !== undefined) {
              existing.level = p3;
              existing.updated_at = updatedAt;
            } else {
              state.grants.push({
                id: randomUUID(),
                workspace_id: p0,
                page_id: p1,
                database_id: null,
                user_id: p2,
                level: p3,
                updated_at: updatedAt,
              });
            }
            return { rows: [{ level: p3 }], rowCount: 1 };
          }
          default:
            throw new Error(`Unhandled domain SQL: ${sql}`);
        }
      },
      release(destroy?: boolean) {
        record.releases += 1;
        record.destroy = destroy ?? false;
      },
    };
  }
}

const adminCompanions = new WeakMap<FakePool, FakePool>();

function adminCompanionOf(fake: FakePool): FakePool {
  let companion = adminCompanions.get(fake);
  if (companion === undefined) {
    companion = new FakePool(undefined, { mode: 'admin' });
    companion.shareStateFrom(fake);
    adminCompanions.set(fake, companion);
  }
  return companion;
}

function domainSql(record: CheckoutRecord): string[] {
  return record.queries.filter((q) => ALL_DOMAIN_SET.has(q.sql)).map((q) => q.sql);
}

function baseInitialState(): Partial<FakeState> {
  return {
    workspaces: [
      { id: WS_A, name: 'Tenant A', slug: 'tenant-a', created_at: new Date(BASE_TIME) },
      { id: WS_B, name: 'Tenant B', slug: 'tenant-b', created_at: new Date(BASE_TIME + 1000) },
    ],
    memberships: [
      { workspace_id: WS_A, user_id: U_M },
      { workspace_id: WS_A, user_id: U_B },
      { workspace_id: WS_B, user_id: U_C },
    ],
    usersIds: new Set<string>([U_M, U_B, U_C, U_GHOST]),
  };
}

function seedPageRow(
  ws: string,
  id: string,
  title: string,
  parentId: string | null,
  tick: number,
): FakePage {
  return {
    workspace_id: ws,
    id,
    title,
    parent_id: parentId,
    kind: 'page',
    created_at: new Date(BASE_TIME + tick * 1000),
  };
}

function assertAllTransactionsShape(fake: FakePool): void {
  for (const record of fake.checkouts) {
    expect(record.queries[0]?.sql).toBe('BEGIN');
    expect(record.queries[1]?.sql).toBe(SET_WORKSPACE_SQL);
    const last = record.queries.at(-1)?.sql;
    expect(last === 'COMMIT' || last === 'ROLLBACK').toBe(true);
    expect(record.releases).toBe(1);
    expect(record.committed !== record.rolledBack).toBe(true);
    expect(record.destroy).toBe(false);
  }
}

async function callPut(
  store: WorkspacePageStore,
  caller: string,
  ws: string,
  page: string,
  target: string,
  level: AccessLevel,
) {
  if (store.putPageGrant === undefined) {
    throw new Error('putPageGrant missing');
  }
  return store.putPageGrant(caller, ws, page, target, level);
}

async function outcomeOf(run: () => Promise<unknown>): Promise<unknown> {
  try {
    const value = await run();
    return { ok: true, value: value === undefined ? null : value };
  } catch (error) {
    if (error instanceof NotNoteError) {
      return { ok: false, code: error.code };
    }
    return { ok: false, code: error instanceof Error ? error.message : 'unknown' };
  }
}

const cleanups: (() => Promise<unknown> | void)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

describe('Postgres store putPageGrant (RLS upsert, transactional checks, and ordering)', () => {
  it('upserts twice with exact SQL and params on RLS client without adminPool, keeping one logical row', async () => {
    const initial = baseInitialState();
    initial.pages = [seedPageRow(WS_A, P_ROOT, 'Root', null, 1)];
    const fake = new FakePool(initial);
    const store = createPostgresWorkspacePageStore({
      pool: fake.asPool(),
      adminPool: adminCompanionOf(fake).asPool(),
    });

    const first = await callPut(store, U_M, WS_A, P_ROOT, U_B, 'read');
    expect(first).toEqual({ pageId: P_ROOT, userId: U_B, level: 'read' });
    const idAfterFirst = fake.state.grants[0]?.id;

    const second = await callPut(store, U_M, WS_A, P_ROOT, U_B, 'none');
    expect(second).toEqual({ pageId: P_ROOT, userId: U_B, level: 'none' });

    const matching = fake.state.grants.filter(
      (g) => g.workspace_id === WS_A && g.page_id === P_ROOT && g.user_id === U_B,
    );
    expect(matching).toHaveLength(1);
    expect(matching[0]?.level).toBe('none');
    expect(matching[0]?.id).toBe(idAfterFirst);
    expect(adminCompanionOf(fake).adminQueries).toEqual([]);
    expect(adminCompanionOf(fake).adminConnectCalls).toBe(0);
    expect(fake.poolQueryCalls).toBe(0);

    assertAllTransactionsShape(fake);
    expect(fake.checkouts.length).toBe(2);
    for (const tx of fake.checkouts) {
      const domain = domainSql(tx);
      expect(domain[0]).toBe(normalizeSql(MEMBERSHIP_SQL));
      expect(domain).toContain(normalizeSql(CHAIN_GRANTS_CTE_SQL));
      expect(domain).toContain(normalizeSql(UPSERT_PAGE_GRANT_SQL));
      expect(tx.queries.find((q) => q.sql === normalizeSql(UPSERT_PAGE_GRANT_SQL))?.params).toEqual(
        [WS_A, P_ROOT, U_B, tx === fake.checkouts[0] ? 'read' : 'none'],
      );
      expect(tx.committed).toBe(true);
    }
  });

  it('checks caller membership -> page exists -> caller manage -> target membership -> upsert with rollback on denial', async () => {
    const initial = baseInitialState();
    initial.pages = [
      seedPageRow(WS_A, P_ROOT, 'Root', null, 1),
      seedPageRow(WS_A, P_C, 'Child C', P_ROOT, 2),
      seedPageRow(WS_B, P_S, 'Other ws page', null, 3),
    ];
    initial.memberships = [
      { workspace_id: WS_A, user_id: U_M },
      { workspace_id: WS_A, user_id: U_B },
      { workspace_id: WS_B, user_id: U_C },
    ];
    initial.grants = [
      {
        id: randomUUID(),
        workspace_id: WS_A,
        page_id: P_C,
        database_id: null,
        user_id: U_GHOST,
        level: 'manage',
        updated_at: new Date(BASE_TIME),
      },
      {
        id: randomUUID(),
        workspace_id: WS_A,
        page_id: P_ROOT,
        database_id: null,
        user_id: U_B,
        level: 'edit',
        updated_at: new Date(BASE_TIME),
      },
    ];
    const fake = new FakePool(initial);
    const store = createPostgresWorkspacePageStore({
      pool: fake.asPool(),
      adminPool: adminCompanionOf(fake).asPool(),
      enforcePageGrants: true,
    });

    const grantsBefore = cloneState(fake.state).grants;

    // Non-member caller with leftover manage grant row must get forbidden after only MEMBERSHIP_SQL.
    const start1 = fake.checkouts.length;
    await expect(callPut(store, U_GHOST, WS_A, P_C, U_B, 'read')).rejects.toMatchObject({
      code: 'forbidden',
    });
    const nonMemberTx = fake.checkouts.slice(start1);
    expect(nonMemberTx).toHaveLength(1);
    expect(nonMemberTx[0]?.rolledBack).toBe(true);
    expect(domainSql(nonMemberTx[0] as CheckoutRecord)).toEqual([normalizeSql(MEMBERSHIP_SQL)]);

    // Nonexistent page in this workspace (even though id exists in WS_B) -> 404 before manage/upsert.
    await expect(callPut(store, U_M, WS_A, P_S, U_B, 'read')).rejects.toMatchObject({
      code: 'page_not_found',
    });
    await expect(callPut(store, U_M, WS_A, randomUUID(), U_B, 'read')).rejects.toMatchObject({
      code: 'page_not_found',
    });

    // Caller with edit (non-manager) probing non-member target -> 403 forbidden, never 400 oracle.
    await expect(callPut(store, U_B, WS_A, P_ROOT, U_GHOST, 'read')).rejects.toMatchObject({
      code: 'forbidden',
    });

    // Target has a users row (U_GHOST in usersIds) but no membership in WS_A -> invalid_body, no upsert.
    const membershipsBefore = structuredClone(fake.state.memberships);
    const startTarget = fake.checkouts.length;
    await expect(callPut(store, U_M, WS_A, P_C, U_GHOST, 'read')).rejects.toMatchObject({
      code: 'invalid_body',
    });
    const targetTxs = fake.checkouts.slice(startTarget);
    expect(targetTxs).toHaveLength(1);
    expect(targetTxs[0]?.rolledBack).toBe(true);
    const targetDomain = domainSql(targetTxs[0] as CheckoutRecord);
    expect(targetDomain).not.toContain(normalizeSql(UPSERT_PAGE_GRANT_SQL));
    expect(targetDomain).not.toContain(normalizeSql(INSERT_MEMBERSHIP_SQL));
    expect(fake.state.memberships).toEqual(membershipsBefore);
    expect(fake.state.grants).toEqual(grantsBefore);

    // Entry validation runs before any checkout.
    const checkoutCountBefore = fake.checkouts.length;
    if (store.putPageGrant === undefined) {
      throw new Error('missing putPageGrant');
    }
    const badCalls: unknown[][] = [
      [U_M, 'not-a-uuid', P_C, U_B, 'read'],
      [U_M, WS_A, 'not-a-uuid', U_B, 'read'],
      [U_M, WS_A, P_C, 'not-a-uuid', 'read'],
      ['not-a-caller-uuid', WS_A, P_C, U_B, 'read'],
      [U_M, WS_A, P_C, U_B, 'owner'],
      [U_M, WS_A, P_C, U_B, null],
      [U_M, WS_A, P_C, U_B, 42],
    ];
    for (const args of badCalls) {
      await expect(
        Promise.resolve().then(() =>
          Reflect.apply(store.putPageGrant as NonNullable<typeof store.putPageGrant>, store, args),
        ),
      ).rejects.toBeInstanceOf(NotNoteError);
    }
    expect(fake.checkouts.length).toBe(checkoutCountBefore);
    expect(fake.poolQueryCalls).toBe(0);
  });

  it('resolves caller manage on single page under none parent per chain while self none denies caller', async () => {
    const initial = baseInitialState();
    initial.pages = [
      seedPageRow(WS_A, P_ROOT, 'Root', null, 1),
      seedPageRow(WS_A, P_C, 'Mid', P_ROOT, 2),
      seedPageRow(WS_A, P_G, 'Target under mid', P_C, 3),
    ];
    const fake = new FakePool(initial);
    const store = createPostgresWorkspacePageStore({
      pool: fake.asPool(),
      adminPool: adminCompanionOf(fake).asPool(),
      enforcePageGrants: true,
    });

    await callPut(store, U_M, WS_A, P_C, U_M, 'none');
    await expect(callPut(store, U_M, WS_A, P_G, U_B, 'read')).rejects.toMatchObject({
      code: 'forbidden',
    });

    await callPut(store, U_B, WS_A, P_G, U_M, 'manage');
    const ok = await callPut(store, U_M, WS_A, P_G, U_B, 'read');
    expect(ok.level).toBe('read');

    await callPut(store, U_B, WS_A, P_ROOT, U_M, 'none');
    const stillManageOnG = await callPut(store, U_M, WS_A, P_G, U_B, 'edit');
    expect(stillManageOnG.level).toBe('edit');
    await expect(callPut(store, U_M, WS_A, P_C, U_B, 'edit')).rejects.toMatchObject({
      code: 'forbidden',
    });
  });
});

describe('Postgres store ACL enforcement with enforcePageGrants: true', () => {
  it('keeps MEMBERSHIP_SQL first on RLS client, never uses pool.query or admin grants SQL, and rolls back ACL failures', async () => {
    const initial = baseInitialState();
    initial.pages = [
      seedPageRow(WS_A, P_ROOT, 'Root', null, 1),
      seedPageRow(WS_A, P_C, 'Child', P_ROOT, 2),
      seedPageRow(WS_A, P_READ, 'ReadParent', null, 3),
    ];
    initial.grants = [
      {
        id: randomUUID(),
        workspace_id: WS_A,
        page_id: P_C,
        database_id: null,
        user_id: U_B,
        level: 'none',
        updated_at: new Date(BASE_TIME),
      },
      {
        id: randomUUID(),
        workspace_id: WS_A,
        page_id: P_READ,
        database_id: null,
        user_id: U_B,
        level: 'read',
        updated_at: new Date(BASE_TIME),
      },
      {
        id: randomUUID(),
        workspace_id: WS_A,
        page_id: null,
        database_id: randomUUID(),
        user_id: U_B,
        level: 'none',
        updated_at: new Date(BASE_TIME),
      },
    ];
    const fake = new FakePool(initial);
    const store = createPostgresWorkspacePageStore({
      pool: fake.asPool(),
      adminPool: adminCompanionOf(fake).asPool(),
      enforcePageGrants: true,
    });

    const listedB = await store.listPages(U_B, WS_A);
    expect(listedB.map((p) => p.id)).toEqual([P_ROOT, P_READ]);

    const pagesBefore = structuredClone(fake.state.pages);
    const ancestorsBefore = structuredClone(fake.state.pageAncestors);
    const grantsBefore = structuredClone(fake.state.grants);
    const startReject = fake.checkouts.length;

    await expect(store.updatePage(U_B, P_C, { title: 'nope' })).rejects.toMatchObject({
      code: 'forbidden',
    });
    await expect(
      store.createPage(U_B, WS_A, { title: 'nope child', parentId: P_READ }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(store.deletePage(U_B, P_C)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(callPut(store, U_B, WS_A, P_READ, U_C, 'read')).rejects.toMatchObject({
      code: 'forbidden',
    });

    const rejectedTxs = fake.checkouts.slice(startReject);
    expect(rejectedTxs.length).toBeGreaterThanOrEqual(4);
    for (const tx of rejectedTxs) {
      expect(tx.rolledBack).toBe(true);
      expect(domainSql(tx)).not.toContain(normalizeSql(UPDATE_PAGE_SQL));
      expect(domainSql(tx)).not.toContain(normalizeSql(DELETE_PAGE_SQL));
      expect(domainSql(tx)).not.toContain(normalizeSql(DELETE_ANCESTORS_SQL));
      expect(domainSql(tx)).not.toContain(normalizeSql(INSERT_PAGE_SQL));
      expect(domainSql(tx)).not.toContain(normalizeSql(UPSERT_PAGE_GRANT_SQL));
      expect(domainSql(tx)).not.toContain(normalizeSql(INSERT_MEMBERSHIP_SQL));
    }
    expect(fake.state.pages).toEqual(pagesBefore);
    expect(fake.state.pageAncestors).toEqual(ancestorsBefore);
    expect(fake.state.grants).toEqual(grantsBefore);

    // Leftover database grant on P_ROOT with level 'none' and page_id NULL must NOT be applied by list.
    const listBCheckout = fake.checkouts[0];
    expect(listBCheckout).toBeDefined();

    // Non-member U_C gets 404 codes even with grant rows if any existed; only MEMBERSHIP_SQL domain queries run.
    const startNonMember = fake.checkouts.length;
    await expect(store.listPages(U_C, WS_A)).rejects.toMatchObject({ code: 'workspace_not_found' });
    await expect(store.createPage(U_C, WS_A, { title: 'x' })).rejects.toMatchObject({
      code: 'workspace_not_found',
    });
    await expect(store.updatePage(U_C, P_ROOT, { title: 'x' })).rejects.toMatchObject({
      code: 'page_not_found',
    });
    await expect(store.deletePage(U_C, P_ROOT)).rejects.toMatchObject({ code: 'page_not_found' });
    for (const tx of fake.checkouts.slice(startNonMember)) {
      expect(domainSql(tx)).toEqual([normalizeSql(MEMBERSHIP_SQL)]);
    }

    // Authorized root create and manager rename still work.
    await store.createPage(U_B, WS_A, { title: 'B root ok', parentId: null });
    const renamed = await store.updatePage(U_M, P_C, { title: 'M renamed' });
    expect(renamed.title).toBe('M renamed');

    assertAllTransactionsShape(fake);
    for (const tx of fake.checkouts) {
      expect(domainSql(tx)[0]).toBe(normalizeSql(MEMBERSHIP_SQL));
    }
    expect(fake.poolQueryCalls).toBe(0);
    expect(adminCompanionOf(fake).adminConnectCalls).toBe(0);
    for (const entry of adminCompanionOf(fake).adminQueries) {
      expect(entry.sql).toBe(normalizeSql(ADMIN_PAGE_WORKSPACE_SQL));
    }
  });

  it('produces identical outcomes to in-memory store across mixed ACL scenarios and cascades grants on delete', async () => {
    const fixedIds = [P_ROOT, P_C, P_G, P_H, P_D, P_S, P_READ, P_READ_CHILD, P_L];
    const makeFixedQueue = () => {
      const q = [...fixedIds];
      let n = 500;
      return () => {
        const next = q.shift();
        if (next !== undefined) return next;
        n += 1;
        return `ffffffff-0000-4000-8000-${String(n).padStart(12, '0')}`;
      };
    };

    const memStore = createInMemoryWorkspacePageStore({
      createId: makeFixedQueue(),
      now: (() => {
        let t = 0;
        return () => new Date(BASE_TIME + t++ * 1000);
      })(),
      workspaces: [{ id: WS_A, name: 'A', slug: 'a-mem', memberIds: [U_M, U_B] }],
      grants: [{ workspaceId: WS_A, pageId: P_S, userId: U_GHOST, level: 'manage' }],
    });

    const initial = baseInitialState();
    initial.grants = [
      {
        id: randomUUID(),
        workspace_id: WS_A,
        page_id: P_S,
        database_id: null,
        user_id: U_GHOST,
        level: 'manage',
        updated_at: new Date(BASE_TIME),
      },
    ];
    const fake = new FakePool(initial);
    const pgStore = createPostgresWorkspacePageStore({
      pool: fake.asPool(),
      adminPool: adminCompanionOf(fake).asPool(),
      createId: makeFixedQueue(),
      enforcePageGrants: true,
    });

    const stores = [memStore, pgStore];
    const runBoth = async (
      fn: (s: WorkspacePageStore) => Promise<unknown>,
      normalize?: (v: unknown) => unknown,
    ) => {
      const results: unknown[] = [];
      for (const s of stores) {
        results.push(await outcomeOf(() => fn(s).then((v) => (normalize ? normalize(v) : v))));
      }
      expect(results[1]).toEqual(results[0]);
      return results[0] as { ok: boolean; value?: unknown; code?: string };
    };

    await runBoth((s) => s.createPage(U_M, WS_A, { title: 'Root', parentId: null }));
    await runBoth((s) => s.createPage(U_M, WS_A, { title: 'C', parentId: P_ROOT }));
    await runBoth((s) => s.createPage(U_M, WS_A, { title: 'G', parentId: P_C }));
    await runBoth((s) => s.createPage(U_M, WS_A, { title: 'H', parentId: P_G }));
    await runBoth((s) => s.createPage(U_M, WS_A, { title: 'D', parentId: P_C }));
    await runBoth((s) => s.createPage(U_M, WS_A, { title: 'S sibling root', parentId: null }));
    await runBoth((s) => s.createPage(U_M, WS_A, { title: 'Read parent', parentId: null }));
    await runBoth((s) => s.createPage(U_M, WS_A, { title: 'Read child', parentId: P_READ }));
    await runBoth((s) => s.createPage(U_M, WS_A, { title: 'Leaf L', parentId: null }));

    const normList = (v: unknown) =>
      (v as PageDto[])
        .map((p) => ({ id: p.id, title: p.title, parentId: p.parentId }))
        .sort((a, b) => a.id.localeCompare(b.id));
    const normPage = (v: unknown) => {
      const p = v as PageDto;
      return { id: p.id, title: p.title, parentId: p.parentId, kind: p.kind };
    };

    await runBoth((s) => callPut(s, U_M, WS_A, P_C, U_B, 'none'));
    await runBoth((s) => callPut(s, U_M, WS_A, P_G, U_B, 'edit'));
    await runBoth((s) => callPut(s, U_M, WS_A, P_READ, U_B, 'read'));

    const listed = await runBoth((s) => s.listPages(U_B, WS_A), normList);
    expect(listed.ok).toBe(true);
    const listedIds = (listed.value as { id: string }[]).map((p) => p.id);
    expect(listedIds).toEqual(expect.arrayContaining([P_ROOT, P_READ, P_READ_CHILD, P_S]));
    for (const hidden of [P_C, P_G, P_H, P_D]) {
      expect(listedIds).not.toContain(hidden);
    }

    const renG = await runBoth((s) => s.updatePage(U_B, P_G, { title: 'G1' }), normPage);
    expect(renG.ok).toBe(true);
    const renH = await runBoth((s) => s.updatePage(U_B, P_H, { title: 'H1' }), normPage);
    expect(renH.ok).toBe(true);
    const renC = await runBoth((s) => s.updatePage(U_B, P_C, { title: 'no' }));
    expect(renC).toEqual({ ok: false, code: 'forbidden' });
    const renD = await runBoth((s) => s.updatePage(U_B, P_D, { title: 'no' }));
    expect(renD).toEqual({ ok: false, code: 'forbidden' });

    const moveToRead = await runBoth((s) => s.updatePage(U_B, P_G, { parentId: P_READ }));
    expect(moveToRead).toEqual({ ok: false, code: 'forbidden' });
    const moveRoot = await runBoth((s) => s.updatePage(U_B, P_H, { parentId: null }), normPage);
    expect(moveRoot.ok).toBe(true);
    const selfCycle = await runBoth((s) => s.updatePage(U_B, P_G, { parentId: P_G }));
    expect(selfCycle).toEqual({ ok: false, code: 'page_cycle' });
    const mgrCycle = await runBoth((s) => s.updatePage(U_M, P_ROOT, { parentId: P_G }));
    expect(mgrCycle).toEqual({ ok: false, code: 'page_cycle' });

    const createUnderRead = await runBoth((s) =>
      s.createPage(U_B, WS_A, { title: 'no child', parentId: P_READ }),
    );
    expect(createUnderRead).toEqual({ ok: false, code: 'forbidden' });

    const delReadChild = await runBoth((s) => s.deletePage(U_B, P_READ_CHILD));
    expect(delReadChild).toEqual({ ok: false, code: 'forbidden' });
    const delNonLeafManager = await runBoth((s) => s.deletePage(U_B, P_ROOT));
    expect(delNonLeafManager).toEqual({ ok: false, code: 'page_has_children' });
    const delEditLeaf = await runBoth((s) => s.deletePage(U_B, P_G));
    expect(delEditLeaf).toEqual({ ok: false, code: 'forbidden' });

    const putNonMgr = await runBoth((s) => callPut(s, U_B, WS_A, P_G, U_C, 'edit'));
    expect(putNonMgr).toEqual({ ok: false, code: 'forbidden' });
    const putTargetNonMember = await runBoth((s) => callPut(s, U_M, WS_A, P_G, U_C, 'edit'));
    expect(putTargetNonMember).toEqual({ ok: false, code: 'invalid_body' });

    // Grant B manage on leaf P_L, then B deletes it -> cascades grant rows.
    await runBoth((s) => callPut(s, U_M, WS_A, P_L, U_B, 'manage'));
    expect(fake.state.grants.some((g) => g.page_id === P_L)).toBe(true);
    const delLeafOk = await runBoth((s) => s.deletePage(U_B, P_L));
    expect(delLeafOk).toEqual({ ok: true, value: null });
    expect(fake.state.grants.some((g) => g.page_id === P_L)).toBe(false);
    expect(fake.state.pages.some((p) => p.id === P_L)).toBe(false);

    // Leftover non-member grants do not admit U_GHOST on either store.
    const ghostList = await runBoth((s) => s.listPages(U_GHOST, WS_A));
    expect(ghostList).toEqual({ ok: false, code: 'workspace_not_found' });
    const ghostCreate = await runBoth((s) => s.createPage(U_GHOST, WS_A, { title: 'x' }));
    expect(ghostCreate).toEqual({ ok: false, code: 'workspace_not_found' });
    const ghostPatch = await runBoth((s) => s.updatePage(U_GHOST, P_S, { title: 'x' }));
    expect(ghostPatch).toEqual({ ok: false, code: 'page_not_found' });
    const ghostDelete = await runBoth((s) => s.deletePage(U_GHOST, P_S));
    expect(ghostDelete).toEqual({ ok: false, code: 'page_not_found' });
    const ghostPut = await runBoth((s) => callPut(s, U_GHOST, WS_A, P_S, U_M, 'edit'));
    expect(ghostPut).toEqual({ ok: false, code: 'forbidden' });
    expect(fake.state.pages.some((p) => p.id === P_S)).toBe(true);

    assertAllTransactionsShape(fake);
    expect(fake.poolQueryCalls).toBe(0);
  });

  it('never issues UPDATE/DELETE/closure SQL on rejected destination move', async () => {
    const initial = baseInitialState();
    initial.pages = [
      seedPageRow(WS_A, P_L, 'Target with edit', null, 1),
      seedPageRow(WS_A, P_READ, 'Read dest', null, 2),
      seedPageRow(WS_A, P_READ_CHILD, 'Child of read dest', P_READ, 3),
    ];
    initial.grants = [
      {
        id: randomUUID(),
        workspace_id: WS_A,
        page_id: P_L,
        database_id: null,
        user_id: U_B,
        level: 'edit',
        updated_at: new Date(BASE_TIME),
      },
      {
        id: randomUUID(),
        workspace_id: WS_A,
        page_id: P_READ,
        database_id: null,
        user_id: U_B,
        level: 'read',
        updated_at: new Date(BASE_TIME),
      },
    ];
    const fake = new FakePool(initial);
    const store = createPostgresWorkspacePageStore({
      pool: fake.asPool(),
      adminPool: adminCompanionOf(fake).asPool(),
      enforcePageGrants: true,
    });

    const pagesBefore = structuredClone(fake.state.pages);
    const startIdx = fake.checkouts.length;
    await expect(store.updatePage(U_B, P_L, { parentId: P_READ })).rejects.toMatchObject({
      code: 'forbidden',
    });
    const txs = fake.checkouts.slice(startIdx);
    expect(txs).toHaveLength(1);
    expect(txs[0]?.rolledBack).toBe(true);
    expect(domainSql(txs[0] as CheckoutRecord)).toContain(normalizeSql(CHAIN_GRANTS_CTE_SQL));
    expect(domainSql(txs[0] as CheckoutRecord)).not.toContain(normalizeSql(UPDATE_PAGE_SQL));
    expect(fake.state.pages).toEqual(pagesBefore);
  });
});

describe('enforcePageGrants omitted/false legacy compatibility and runServer wiring', () => {
  it('issues zero new SQL and ignores restrictive grants when enforcePageGrants is omitted or false', async () => {
    for (const explicit of [undefined, false] as const) {
      const initial = baseInitialState();
      initial.pages = [
        seedPageRow(WS_A, P_ROOT, 'Root', null, 1),
        seedPageRow(WS_A, P_C, 'Child', P_ROOT, 2),
        seedPageRow(WS_A, P_G, 'Leaf G', P_C, 3),
      ];
      initial.grants = [
        {
          id: randomUUID(),
          workspace_id: WS_A,
          page_id: P_C,
          database_id: null,
          user_id: U_B,
          level: 'none',
          updated_at: new Date(BASE_TIME),
        },
      ];
      const fake = new FakePool(initial, { strictLegacy: true });
      const store = createPostgresWorkspacePageStore({
        pool: fake.asPool(),
        adminPool: adminCompanionOf(fake).asPool(),
        ...(explicit === undefined ? {} : { enforcePageGrants: explicit }),
      });

      const listed = await store.listPages(U_B, WS_A);
      expect(listed.map((p) => p.id)).toEqual([P_ROOT, P_C, P_G]);
      const created = await store.createPage(U_B, WS_A, {
        title: 'Under none parent',
        parentId: P_C,
      });
      expect(created.parentId).toBe(P_C);
      await store.updatePage(U_B, P_C, { title: 'Renamed despite none' });
      await store.deletePage(U_B, created.id);

      for (const tx of fake.checkouts) {
        for (const sql of domainSql(tx)) {
          expect(LEGACY_DOMAIN_SET.has(sql)).toBe(true);
        }
      }
      expect(fake.poolQueryCalls).toBe(0);
    }
  });

  it('wires enforcePageGrants: true in runServer via createPool DI and enforces over real HTTP before closing owned pools', async () => {
    const rlsFake = new FakePool(
      {
        ...baseInitialState(),
        pages: [
          seedPageRow(WS_A, P_ROOT, 'Root', null, 1),
          seedPageRow(WS_A, P_C, 'Child C', P_ROOT, 2),
        ],
        pageAncestors: [{ workspace_id: WS_A, page_id: P_C, ancestor_id: P_ROOT, depth: 1 }],
      },
      { mode: 'rls' },
    );
    const adminFake = new FakePool(undefined, { mode: 'admin' });
    adminFake.shareStateFrom(rlsFake);

    const configs: { connectionString: string; connectionTimeoutMillis: number }[] = [];
    const rlsUrl = 'postgresql://rls-unused@127.0.0.1:1/rls-db';
    const adminUrl = 'postgresql://admin-unused@127.0.0.1:1/admin-db';
    const createPool = vi.fn(
      (config: { connectionString: string; connectionTimeoutMillis: number }) => {
        configs.push(config);
        if (configs.length === 1) return rlsFake.asPool();
        if (configs.length === 2) return adminFake.asPool();
        throw new Error('unexpected extra pool');
      },
    );

    const signals = new EventEmitter();
    const stdout = {
      text: '',
      write(s: string) {
        this.text += s;
        return true;
      },
    };
    const stderr = {
      text: '',
      write(s: string) {
        this.text += s;
        return true;
      },
    };

    const exitPromise = runServer({
      env: {
        API_HOST: '127.0.0.1',
        API_PORT: '0',
        DATABASE_URL: rlsUrl,
        DATABASE_ADMIN_URL: adminUrl,
      },
      signals,
      stdout,
      stderr,
      createPool,
    });
    cleanups.push(async () => {
      if (signals.eventNames().length > 0) {
        signals.emit('SIGTERM');
      }
      await exitPromise.catch(() => undefined);
    });

    await vi.waitFor(() => expect(stdout.text).toContain('Listening on'), { interval: 5 });
    const baseUrl = /Listening on (http:\/\/[^\s]+)/.exec(stdout.text)?.[1] ?? '';
    expect(baseUrl).not.toBe('');

    const putHttp = (target: string, level: AccessLevel) =>
      fetch(`${baseUrl}/v1/workspaces/${WS_A}/pages/${P_C}/grants/${target}`, {
        method: 'PUT',
        headers: { authorization: `Bearer stub:${U_M}`, 'content-type': 'application/json' },
        body: JSON.stringify({ level }),
      });

    const r1 = await putHttp(U_B, 'none');
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({ pageId: P_C, userId: U_B, level: 'none' });

    const listB = await fetch(`${baseUrl}/v1/workspaces/${WS_A}/pages`, {
      headers: { authorization: `Bearer stub:${U_B}` },
    });
    expect(listB.status).toBe(200);
    const listBody = (await listB.json()) as PageDto[];
    expect(listBody.map((p) => p.id)).toEqual([P_ROOT]);

    const patchB = await fetch(`${baseUrl}/v1/pages/${P_C}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer stub:${U_B}`, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'blocked' }),
    });
    expect(patchB.status).toBe(403);
    expect(await patchB.json()).toEqual({ error: 'forbidden' });

    const delBDenied = await fetch(`${baseUrl}/v1/pages/${P_C}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer stub:${U_B}` },
    });
    expect(delBDenied.status).toBe(403);

    const r2 = await putHttp(U_B, 'manage');
    expect(r2.status).toBe(200);
    const delBOk = await fetch(`${baseUrl}/v1/pages/${P_C}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer stub:${U_B}` },
    });
    expect(delBOk.status).toBe(204);
    expect(rlsFake.state.grants.some((g) => g.page_id === P_C)).toBe(false);

    expect(createPool).toHaveBeenCalledTimes(2);
    expect(configs).toEqual([
      { connectionString: rlsUrl, connectionTimeoutMillis: 5_000 },
      { connectionString: adminUrl, connectionTimeoutMillis: 5_000 },
    ]);
    expect(rlsFake.poolQueryCalls).toBe(0);
    expect(adminFake.adminConnectCalls).toBe(0);
    for (const q of adminFake.adminQueries) {
      expect(q.sql).toBe(normalizeSql(ADMIN_PAGE_WORKSPACE_SQL));
    }
    for (const tx of rlsFake.checkouts) {
      expect(tx.queries[0]?.sql).toBe('BEGIN');
      expect(tx.queries[1]?.sql).toBe(SET_WORKSPACE_SQL);
      expect(tx.releases).toBe(1);
    }
    expect(
      rlsFake.checkouts.some((tx) => domainSql(tx).includes(normalizeSql(UPSERT_PAGE_GRANT_SQL))),
    ).toBe(true);
    expect(
      rlsFake.checkouts.some((tx) => domainSql(tx).includes(normalizeSql(CHAIN_GRANTS_CTE_SQL))),
    ).toBe(true);

    signals.emit('SIGTERM');
    expect(await exitPromise).toBe(0);
    expect(stderr.text).toBe('');
    expect(rlsFake.endCalls).toBe(1);
    expect(adminFake.endCalls).toBe(1);
    expect(signals.eventNames()).toEqual([]);
  });

  it('supports createApiServer with Postgres store enforcePageGrants true for list and move ACL over HTTP', async () => {
    const initial = baseInitialState();
    initial.pages = [
      seedPageRow(WS_A, P_ROOT, 'Root', null, 1),
      seedPageRow(WS_A, P_C, 'Restricted child', P_ROOT, 2),
      seedPageRow(WS_A, P_S, 'Open root', null, 3),
    ];
    initial.grants = [
      {
        id: randomUUID(),
        workspace_id: WS_A,
        page_id: P_C,
        database_id: null,
        user_id: U_B,
        level: 'none',
        updated_at: new Date(BASE_TIME),
      },
    ];
    const fake = new FakePool(initial);
    const store = createPostgresWorkspacePageStore({
      pool: fake.asPool(),
      adminPool: adminCompanionOf(fake).asPool(),
      enforcePageGrants: true,
    });
    const server: Server = createApiServer({ store });
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          if (!server.listening) {
            resolve();
            return;
          }
          server.close(() => resolve());
        }),
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no tcp address');
    const base = `http://127.0.0.1:${address.port}`;

    const listRes = await fetch(`${base}/v1/workspaces/${WS_A}/pages`, {
      headers: { authorization: `Bearer stub:${U_B}` },
    });
    expect(listRes.status).toBe(200);
    expect(((await listRes.json()) as PageDto[]).map((p) => p.id)).toEqual([P_ROOT, P_S]);

    const moveIntoNone = await fetch(`${base}/v1/pages/${P_S}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer stub:${U_B}`, 'content-type': 'application/json' },
      body: JSON.stringify({ parentId: P_C }),
    });
    expect(moveIntoNone.status).toBe(403);
    expect(await moveIntoNone.json()).toEqual({ error: 'forbidden' });

    const moveToRoot = await fetch(`${base}/v1/pages/${P_S}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer stub:${U_B}`, 'content-type': 'application/json' },
      body: JSON.stringify({ parentId: null }),
    });
    expect(moveToRoot.status).toBe(200);
    expect(((await moveToRoot.json()) as PageDto).parentId).toBeNull();
  });
});
