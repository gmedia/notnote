import { NotNoteError } from '@notnote/shared';
import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import {
  ALL_PAGES_SQL,
  CHILD_PAGE_SQL,
  createPostgresWorkspacePageStore,
  DELETE_ANCESTORS_SQL,
  DELETE_PAGE_SQL,
  DIRECTORY_LOOKUP_CONTEXT_ID,
  DIRECTORY_WORKSPACES_FOR_PAGE_SQL,
  DIRECTORY_WORKSPACES_FOR_USER_SQL,
  INSERT_ANCESTOR_SQL,
  INSERT_MEMBERSHIP_SQL,
  INSERT_PAGE_SQL,
  INSERT_WORKSPACE_SQL,
  LOCK_WORKSPACE_SQL,
  MEMBERSHIP_SQL,
  PAGE_ID_SQL,
  UPDATE_PAGE_SQL,
  WORKSPACE_BY_ID_SQL,
} from '../src/postgres-store';

const SET_WORKSPACE_SQL = "SELECT set_config('app.workspace_id', $1, true)";
const BASE_TIME = Date.parse('2026-02-01T00:00:00.000Z');

const U_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const U_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const W_VICTIM = '11111111-1111-4111-8111-111111111111';
const W_MEMBER = '22222222-2222-4222-8222-222222222222';
const W_OTHER = '33333333-3333-4333-8333-333333333333';
const P_VICTIM = '44444444-4444-4444-8444-444444444444';
const P_MEMBER = '55555555-5555-4555-8555-555555555555';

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

interface FakePageDirectoryRow {
  workspace_id: string;
  page_id: string;
}

interface FakeState {
  workspaces: FakeWorkspace[];
  memberships: FakeMembership[];
  usersIds: Set<string>;
  pages: FakePage[];
  pageAncestors: FakeAncestor[];
  membershipDirectory: FakeMembership[];
  pageDirectory: FakePageDirectoryRow[];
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

function cloneState(state: FakeState): FakeState {
  return structuredClone(state);
}

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

const DOMAIN_SQL_SET = new Set(
  [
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
    DIRECTORY_WORKSPACES_FOR_USER_SQL,
    DIRECTORY_WORKSPACES_FOR_PAGE_SQL,
  ].map(normalizeSql),
);

const DIRECTORY_SQL_SET = new Set(
  [DIRECTORY_WORKSPACES_FOR_USER_SQL, DIRECTORY_WORKSPACES_FOR_PAGE_SQL].map(normalizeSql),
);

function isDirectorySql(sql: string): boolean {
  return DIRECTORY_SQL_SET.has(sql);
}

class FakePool {
  readonly state: FakeState;
  readonly checkouts: CheckoutRecord[] = [];
  poolQueryCalls = 0;
  failNextRollback = false;
  private injections: { sql: string; times: number; makeError: () => unknown }[] = [];
  private nextCheckoutId = 1;

  constructor(initial?: Partial<FakeState>) {
    const memberships = initial?.memberships ?? [];
    const pages = initial?.pages ?? [];
    this.state = {
      workspaces: initial?.workspaces ?? [],
      memberships,
      usersIds: initial?.usersIds ?? new Set([U_A, U_B]),
      pages,
      pageAncestors: initial?.pageAncestors ?? [],
      membershipDirectory: initial?.membershipDirectory ?? memberships.map((m) => ({ ...m })),
      pageDirectory:
        initial?.pageDirectory ??
        pages.map((p) => ({ workspace_id: p.workspace_id, page_id: p.id })),
      clockTick: 1,
    };
  }

  injectError(sql: string, times: number, makeError: () => unknown): void {
    this.injections.push({ sql: normalizeSql(sql), times, makeError });
  }

  private consumeInjection(sql: string): unknown {
    const normalized = normalizeSql(sql);
    const index = this.injections.findIndex((entry) => entry.sql === normalized && entry.times > 0);
    if (index < 0) {
      return undefined;
    }
    const entry = this.injections[index];
    entry.times -= 1;
    return entry.makeError();
  }

  asPool(): Pool {
    const self = this;
    const adapter = {
      async connect() {
        return self.createClient();
      },
      async query() {
        self.poolQueryCalls += 1;
        throw new Error('pool.query() must never be used');
      },
    };
    return adapter as unknown as Pool;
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
          if (params[0] === undefined || state.clockTick < 0) {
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
          if (self.failNextRollback) {
            self.failNextRollback = false;
            throw new Error('simulated rollback failure');
          }
          if (snapshot !== null) {
            const restored = cloneState(snapshot);
            state.workspaces = restored.workspaces;
            state.memberships = restored.memberships;
            state.usersIds = restored.usersIds;
            state.pages = restored.pages;
            state.pageAncestors = restored.pageAncestors;
            state.membershipDirectory = restored.membershipDirectory;
            state.pageDirectory = restored.pageDirectory;
            state.clockTick = restored.clockTick;
          }
          snapshot = null;
          guc = '';
          record.rolledBack = true;
          return { rows: [], rowCount: 0 };
        }

        const injected = self.consumeInjection(sql);
        if (injected !== undefined) {
          throw injected;
        }

        if (!DOMAIN_SQL_SET.has(sql)) {
          throw new Error(`Unexpected SQL in FakePool: ${sql}`);
        }
        if (guc === null) {
          throw new Error('Domain SQL executed without workspace GUC');
        }

        const p0 = params[0] === undefined ? '' : String(params[0]);
        const p1 = params[1] === undefined ? '' : String(params[1]);
        const p2 = params[2] === undefined ? '' : String(params[2]);
        const p3 = params[3] === undefined ? null : (params[3] as string | null);

        switch (sql) {
          case normalizeSql(DIRECTORY_WORKSPACES_FOR_USER_SQL): {
            const found = state.membershipDirectory
              .filter((row) => row.user_id === p0)
              .map((row) => ({ workspace_id: row.workspace_id }))
              .sort((a, b) => a.workspace_id.localeCompare(b.workspace_id));
            return { rows: found, rowCount: found.length };
          }
          case normalizeSql(DIRECTORY_WORKSPACES_FOR_PAGE_SQL): {
            const found = state.pageDirectory
              .filter((row) => row.page_id === p0)
              .map((row) => ({ workspace_id: row.workspace_id }))
              .sort((a, b) => a.workspace_id.localeCompare(b.workspace_id));
            return { rows: found, rowCount: found.length };
          }
          case normalizeSql(MEMBERSHIP_SQL): {
            const found = state.memberships.filter(
              (m) => m.workspace_id === p0 && m.user_id === p1 && m.workspace_id === guc,
            );
            return { rows: found.map(() => ({ one: 1 })), rowCount: found.length };
          }
          case normalizeSql(WORKSPACE_BY_ID_SQL):
          case normalizeSql(LOCK_WORKSPACE_SQL): {
            const rows = state.workspaces
              .filter((w) => w.id === p0 && w.id === guc)
              .map((w) =>
                sql === normalizeSql(WORKSPACE_BY_ID_SQL)
                  ? { id: w.id, name: w.name, slug: w.slug, created_at: w.created_at }
                  : { id: w.id },
              );
            return { rows, rowCount: rows.length };
          }
          case normalizeSql(INSERT_WORKSPACE_SQL): {
            if (p0 !== guc) {
              throw new FakePgError('42501', 'tenant_isolation');
            }
            if (state.workspaces.some((w) => w.slug === p2)) {
              throw new FakePgError('23505', 'workspaces_slug_key');
            }
            const row: FakeWorkspace = {
              id: p0,
              name: p1,
              slug: p2,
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
            state.membershipDirectory.push({ workspace_id: p0, user_id: p1 });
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
            const pageId = p1;
            const parentId = p3;
            if (!state.workspaces.some((w) => w.id === p0)) {
              throw new FakePgError('23503', 'pages_workspace_fk');
            }
            if (
              parentId !== null &&
              !state.pages.some((page) => page.workspace_id === p0 && page.id === parentId)
            ) {
              throw new FakePgError('23503', 'pages_parent_fk');
            }
            if (parentId !== null && parentId === pageId) {
              throw new FakePgError('23514', 'pages_parent_not_self_check');
            }
            const row: FakePage = {
              workspace_id: p0,
              id: pageId,
              title: p2,
              parent_id: parentId,
              kind: 'page',
              created_at: new Date(BASE_TIME + state.clockTick++ * 1000),
            };
            state.pages.push(row);
            state.pageDirectory.push({ workspace_id: p0, page_id: pageId });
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
            if (p3 === p1) {
              throw new FakePgError('23514', 'pages_parent_not_self_check');
            }
            page.title = p2;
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
            state.pageDirectory = state.pageDirectory.filter(
              (entry) => !(entry.workspace_id === p0 && entry.page_id === p1),
            );
            return { rows: [], rowCount: 1 };
          }
          case normalizeSql(INSERT_ANCESTOR_SQL): {
            const depth = Number(params[3]);
            if (
              state.pageAncestors.some(
                (anc) =>
                  anc.workspace_id === p0 &&
                  anc.page_id === p1 &&
                  (anc.ancestor_id === p2 || anc.depth === depth),
              )
            ) {
              throw new Error('Duplicate page_ancestors primary key or depth constraint');
            }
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

function domainQueries(record: CheckoutRecord): QueryEvent[] {
  return record.queries.filter((event) => DOMAIN_SQL_SET.has(event.sql));
}

function domainSql(record: CheckoutRecord): string[] {
  return domainQueries(record).map((event) => event.sql);
}

function assertTransactionShape(fake: FakePool): void {
  for (const record of fake.checkouts) {
    expect(record.queries[0]?.sql).toBe('BEGIN');
    expect(record.queries[1]?.sql).toBe(SET_WORKSPACE_SQL);
    expect(record.queries[1]?.params[0]).toEqual(expect.any(String));
    expect(
      record.queries.at(-1)?.sql === 'COMMIT' || record.queries.at(-1)?.sql === 'ROLLBACK',
    ).toBe(true);
    expect(record.releases).toBe(1);
    expect(record.committed !== record.rolledBack).toBe(true);
  }
}

describe('PostgresWorkspacePageStore transaction and RLS discipline', () => {
  it('runs BEGIN -> set_config -> domain SQL -> COMMIT/ROLLBACK on one dedicated client for every method', async () => {
    const fake = new FakePool();
    const store = createPostgresWorkspacePageStore({ pool: fake.asPool() });

    const ws = await store.createWorkspace(U_A, { name: 'Workspace', slug: 'ws-tx-shape' });
    await store.listWorkspaces(U_A);
    await store.listPages(U_A, ws.id);
    const p1 = await store.createPage(U_A, ws.id, { title: 'P1' });
    const p2 = await store.createPage(U_A, ws.id, { title: 'P2' });
    await store.updatePage(U_A, p2.id, { parentId: p1.id });
    await store.deletePage(U_A, p2.id);

    assertTransactionShape(fake);
    expect(fake.poolQueryCalls).toBe(0);
    expect(fake.checkouts.length).toBeGreaterThanOrEqual(7);

    const createTx = fake.checkouts[0];
    if (!createTx) throw new Error('missing checkout');
    expect(domainSql(createTx)[0]).toBe(normalizeSql(INSERT_WORKSPACE_SQL));

    let sawDirectoryLookup = false;
    for (const record of fake.checkouts.slice(1)) {
      const domain = domainSql(record);
      if (domain[0] !== undefined && isDirectorySql(domain[0])) {
        sawDirectoryLookup = true;
        expect(domain.every(isDirectorySql)).toBe(true);
        expect(record.queries[1]?.params[0]).toBe(DIRECTORY_LOOKUP_CONTEXT_ID);
      } else {
        expect(domain[0]).toBe(normalizeSql(MEMBERSHIP_SQL));
      }
    }
    expect(sawDirectoryLookup).toBe(true);
  });

  it('checks memberships before any data SQL and never touches victim data for non-members', async () => {
    const fake = new FakePool({
      workspaces: [
        {
          id: W_VICTIM,
          name: 'Victim',
          slug: 'victim-ws',
          created_at: new Date(BASE_TIME),
        },
      ],
      memberships: [],
      pages: [
        {
          workspace_id: W_VICTIM,
          id: P_VICTIM,
          title: 'Victim secret page',
          parent_id: null,
          kind: 'page',
          created_at: new Date(BASE_TIME),
        },
      ],
    });
    const store = createPostgresWorkspacePageStore({
      pool: fake.asPool(),
      workspaceIds: [W_VICTIM],
    });

    await expect(store.listPages(U_A, W_VICTIM)).rejects.toMatchObject({
      code: 'workspace_not_found',
    });
    await expect(store.updatePage(U_A, P_VICTIM, { title: 'pwned' })).rejects.toMatchObject({
      code: 'page_not_found',
    });
    await expect(store.deletePage(U_A, P_VICTIM)).rejects.toMatchObject({
      code: 'page_not_found',
    });
    await expect(store.createPage(U_A, W_VICTIM, { title: 'pwn' })).rejects.toMatchObject({
      code: 'workspace_not_found',
    });
    expect(await store.listWorkspaces(U_A)).toEqual([]);

    const forbiddenAfterFailedMembership = [
      normalizeSql(WORKSPACE_BY_ID_SQL),
      normalizeSql(LOCK_WORKSPACE_SQL),
      normalizeSql(INSERT_WORKSPACE_SQL),
      normalizeSql(ALL_PAGES_SQL),
      normalizeSql(PAGE_ID_SQL),
      normalizeSql(CHILD_PAGE_SQL),
      normalizeSql(INSERT_PAGE_SQL),
      normalizeSql(UPDATE_PAGE_SQL),
      normalizeSql(DELETE_PAGE_SQL),
      normalizeSql(INSERT_ANCESTOR_SQL),
      normalizeSql(DELETE_ANCESTORS_SQL),
    ];

    for (const record of fake.checkouts) {
      const domain = domainSql(record);
      if (domain[0] !== undefined && isDirectorySql(domain[0])) {
        expect(domain.every(isDirectorySql)).toBe(true);
      } else if (domain.length > 0) {
        expect(domain[0]).toBe(normalizeSql(MEMBERSHIP_SQL));
      }
      for (const sql of forbiddenAfterFailedMembership) {
        expect(domain).not.toContain(sql);
      }
    }

    expect(fake.state.workspaces).toHaveLength(1);
    expect(fake.state.pages).toHaveLength(1);
    expect(fake.state.pages[0]?.title).toBe('Victim secret page');
    expect(fake.state.memberships).toHaveLength(0);
    assertTransactionShape(fake);
  });

  it('never trusts stale page hints or cached candidate IDs as authorization after membership revocation', async () => {
    const fake = new FakePool({
      workspaces: [
        { id: W_MEMBER, name: 'Member', slug: 'member-ws', created_at: new Date(BASE_TIME) },
      ],
      memberships: [{ workspace_id: W_MEMBER, user_id: U_A }],
      pages: [
        {
          workspace_id: W_MEMBER,
          id: P_MEMBER,
          title: 'Original',
          parent_id: null,
          kind: 'page',
          created_at: new Date(BASE_TIME),
        },
      ],
    });
    const store = createPostgresWorkspacePageStore({ pool: fake.asPool() });

    await store.listPages(U_A, W_MEMBER);
    fake.state.memberships = [];
    expect(fake.state.membershipDirectory).toHaveLength(1);
    fake.checkouts.length = 0;

    await expect(store.updatePage(U_A, P_MEMBER, { title: 'should fail' })).rejects.toMatchObject({
      code: 'page_not_found',
    });
    await expect(store.deletePage(U_A, P_MEMBER)).rejects.toMatchObject({
      code: 'page_not_found',
    });
    expect(await store.listWorkspaces(U_A)).toEqual([]);

    expect(fake.state.pages[0]?.title).toBe('Original');
    for (const record of fake.checkouts) {
      const domain = domainSql(record);
      if (domain[0] !== undefined && isDirectorySql(domain[0])) {
        expect(domain.every(isDirectorySql)).toBe(true);
      } else {
        expect(domain).toEqual([normalizeSql(MEMBERSHIP_SQL)]);
      }
    }
  });

  it('learns candidates only from successful membership-verified calls, with hints ordered first', async () => {
    const fake = new FakePool({
      workspaces: [
        { id: W_MEMBER, name: 'Member', slug: 'member-ws-learn', created_at: new Date(BASE_TIME) },
        { id: W_OTHER, name: 'Other', slug: 'other-ws-learn', created_at: new Date(BASE_TIME) },
      ],
      memberships: [{ workspace_id: W_MEMBER, user_id: U_A }],
      pages: [
        {
          workspace_id: W_MEMBER,
          id: P_MEMBER,
          title: 'Learned',
          parent_id: null,
          kind: 'page',
          created_at: new Date(BASE_TIME),
        },
      ],
    });
    const store = createPostgresWorkspacePageStore({ pool: fake.asPool() });

    await expect(store.listPages(U_A, W_OTHER)).rejects.toMatchObject({
      code: 'workspace_not_found',
    });

    fake.checkouts.length = 0;
    await store.listWorkspaces(U_A);
    for (const record of fake.checkouts) {
      expect(record.queries[1]?.params[0]).not.toBe(W_OTHER);
    }

    await store.listPages(U_A, W_MEMBER);
    fake.checkouts.length = 0;
    const updated = await store.updatePage(U_A, P_MEMBER, { title: 'Via hint' });
    expect(updated.title).toBe('Via hint');
    const workspaceProbes = fake.checkouts.filter(
      (record) => domainSql(record)[0] === normalizeSql(MEMBERSHIP_SQL),
    );
    expect(workspaceProbes).toHaveLength(1);
    expect(workspaceProbes[0]?.queries[1]?.params[0]).toBe(W_MEMBER);

    fake.checkouts.length = 0;
    const listed = await store.listWorkspaces(U_A);
    expect(listed.map((w) => w.id)).toEqual([W_MEMBER]);
    expect(fake.checkouts.some((c) => c.queries[1]?.params[0] === W_MEMBER)).toBe(true);
  });
});

describe('PostgresWorkspacePageStore atomicity and SQLSTATE mapping', () => {
  it('rolls back workspace insert on 23503 membership FK and does not cache the failed candidate', async () => {
    const fake = new FakePool({ usersIds: new Set([U_A]) });
    const failedId = '66666666-6666-4666-8666-666666666666';
    const store = createPostgresWorkspacePageStore({
      pool: fake.asPool(),
      createId: () => failedId,
    });
    const unprovisionedId = '77777777-7777-4777-8777-777777777777';

    await expect(
      store.createWorkspace(unprovisionedId, { name: 'Orphan', slug: 'orphan-slug' }),
    ).rejects.toMatchObject({ code: 'user_not_provisioned' });

    expect(fake.state.workspaces).toHaveLength(0);
    expect(fake.state.memberships).toHaveLength(0);
    expect(fake.checkouts[0]?.rolledBack).toBe(true);
    expect(fake.checkouts[0]?.destroy).toBe(false);
    assertTransactionShape(fake);

    expect(fake.state.membershipDirectory).toHaveLength(0);
    fake.checkouts.length = 0;
    await expect(store.listWorkspaces(U_A)).resolves.toEqual([]);
    expect(fake.checkouts).toHaveLength(1);
    const onlyCheckout = fake.checkouts[0];
    if (!onlyCheckout) throw new Error('missing directory checkout');
    expect(domainSql(onlyCheckout)).toEqual([normalizeSql(DIRECTORY_WORKSPACES_FOR_USER_SQL)]);

    await expect(
      store.createWorkspace(U_A, { name: 'Good', slug: 'good-slug' }),
    ).resolves.toMatchObject({ id: failedId });
  });

  it('maps duplicate slug 23505, page FK 23503, cycle 23514, and restrict 23001 backstops', async () => {
    const fake = new FakePool({
      workspaces: [
        { id: W_MEMBER, name: 'Existing', slug: 'taken-slug', created_at: new Date(BASE_TIME) },
      ],
      memberships: [{ workspace_id: W_MEMBER, user_id: U_A }],
      pages: [
        {
          workspace_id: W_MEMBER,
          id: P_MEMBER,
          title: 'Existing page',
          parent_id: null,
          kind: 'page',
          created_at: new Date(BASE_TIME),
        },
      ],
    });
    const store = createPostgresWorkspacePageStore({
      pool: fake.asPool(),
      workspaceIds: [W_MEMBER],
    });

    await expect(
      store.createWorkspace(U_A, { name: 'Dup', slug: 'taken-slug' }),
    ).rejects.toMatchObject({
      code: 'workspace_slug_conflict',
    });
    expect(fake.state.workspaces).toHaveLength(1);
    expect(fake.checkouts[0]?.rolledBack).toBe(true);

    fake.injectError(INSERT_PAGE_SQL, 1, () => new FakePgError('23503', 'pages_parent_fk'));
    await expect(store.createPage(U_A, W_MEMBER, { title: 'FK fail' })).rejects.toMatchObject({
      code: 'invalid_parent',
    });

    fake.injectError(
      UPDATE_PAGE_SQL,
      1,
      () => new FakePgError('23514', 'pages_parent_not_self_check'),
    );
    await expect(store.updatePage(U_A, P_MEMBER, { title: 'new' })).rejects.toMatchObject({
      code: 'page_cycle',
    });
    expect(fake.state.pages[0]?.title).toBe('Existing page');

    fake.injectError(DELETE_PAGE_SQL, 1, () => new FakePgError('23001', 'pages_parent_fk'));
    await expect(store.deletePage(U_A, P_MEMBER)).rejects.toMatchObject({
      code: 'page_has_children',
    });
    expect(fake.state.pages).toHaveLength(1);
    assertTransactionShape(fake);
  });

  it('rethrows unknown errors unchanged with ROLLBACK and destroys client if ROLLBACK fails', async () => {
    const fake = new FakePool({
      workspaces: [
        { id: W_MEMBER, name: 'Existing', slug: 'existing-ws', created_at: new Date(BASE_TIME) },
      ],
      memberships: [{ workspace_id: W_MEMBER, user_id: U_A }],
    });
    const store = createPostgresWorkspacePageStore({ pool: fake.asPool() });
    const boom = new Error('connection lost mid-query');

    fake.injectError(ALL_PAGES_SQL, 1, () => boom);
    await expect(store.listPages(U_A, W_MEMBER)).rejects.toBe(boom);
    expect(fake.checkouts[0]?.rolledBack).toBe(true);
    expect(fake.checkouts[0]?.destroy).toBe(false);

    fake.injectError(ALL_PAGES_SQL, 1, () => boom);
    fake.failNextRollback = true;
    await expect(store.listPages(U_A, W_MEMBER)).rejects.toBe(boom);
    expect(fake.checkouts[1]?.destroy).toBe(true);
    expect(fake.checkouts[1]?.releases).toBe(1);
  });
});

describe('PostgresWorkspacePageStore tree closure and SQL safety', () => {
  it('maintains exact page_ancestors on create and subtree move and removes stale closure rows', async () => {
    const fake = new FakePool();
    let counter = 1;
    const store = createPostgresWorkspacePageStore({
      pool: fake.asPool(),
      createId: () => `99999999-9999-4999-8999-${String(counter++).padStart(12, '0')}`,
    });

    const ws = await store.createWorkspace(U_A, { name: 'Tree', slug: 'closure-tree' });
    const rootA = await store.createPage(U_A, ws.id, { title: 'Root A' });
    const child = await store.createPage(U_A, ws.id, { title: 'Child', parentId: rootA.id });
    const grandchild = await store.createPage(U_A, ws.id, {
      title: 'Grandchild',
      parentId: child.id,
    });
    const rootB = await store.createPage(U_A, ws.id, { title: 'Root B' });

    const ancestorsFor = (pageId: string) =>
      fake.state.pageAncestors
        .filter((row) => row.page_id === pageId)
        .map((row) => [row.ancestor_id, row.depth])
        .sort((a, b) => Number(a[1]) - Number(b[1]));

    expect(ancestorsFor(rootA.id)).toEqual([]);
    expect(ancestorsFor(child.id)).toEqual([[rootA.id, 1]]);
    expect(ancestorsFor(grandchild.id)).toEqual([
      [child.id, 1],
      [rootA.id, 2],
    ]);

    fake.checkouts.length = 0;
    const moved = await store.updatePage(U_A, child.id, { parentId: rootB.id, title: 'Moved' });
    expect(moved.parentId).toBe(rootB.id);
    expect(ancestorsFor(child.id)).toEqual([[rootB.id, 1]]);
    expect(ancestorsFor(grandchild.id)).toEqual([
      [child.id, 1],
      [rootB.id, 2],
    ]);
    expect(fake.state.pageAncestors.some((row) => row.ancestor_id === rootA.id)).toBe(false);

    fake.checkouts.length = 0;
    await store.updatePage(U_A, grandchild.id, { title: 'Rename only' });
    const renameTx = fake.checkouts.find(
      (record) => domainSql(record)[0] === normalizeSql(MEMBERSHIP_SQL),
    );
    if (!renameTx) throw new Error('no workspace update checkout');
    const renameSql = domainSql(renameTx);
    expect(renameSql).not.toContain(normalizeSql(DELETE_ANCESTORS_SQL));
    expect(renameSql).not.toContain(normalizeSql(INSERT_ANCESTOR_SQL));

    await expect(store.deletePage(U_A, rootB.id)).rejects.toMatchObject({
      code: 'page_has_children',
    });

    await store.deletePage(U_A, grandchild.id);
    expect(fake.state.pageAncestors.some((row) => row.page_id === grandchild.id)).toBe(false);
  });

  it('rejects self and indirect cycles in SQL transactions and serializes concurrent moves', async () => {
    const fake = new FakePool();
    let counter = 1;
    const store = createPostgresWorkspacePageStore({
      pool: fake.asPool(),
      createId: () => `88888888-8888-4888-8888-${String(counter++).padStart(12, '0')}`,
    });
    const ws = await store.createWorkspace(U_A, { name: 'Cycles', slug: 'sql-cycles' });
    const a = await store.createPage(U_A, ws.id, { title: 'A' });
    const b = await store.createPage(U_A, ws.id, { title: 'B', parentId: a.id });
    const c = await store.createPage(U_A, ws.id, { title: 'C', parentId: b.id });

    await expect(store.updatePage(U_A, a.id, { parentId: a.id })).rejects.toMatchObject({
      code: 'page_cycle',
    });
    await expect(store.updatePage(U_A, a.id, { parentId: c.id })).rejects.toMatchObject({
      code: 'page_cycle',
    });

    const results = await Promise.allSettled([
      store.updatePage(U_A, a.id, { parentId: b.id }),
      store.updatePage(U_A, b.id, { parentId: a.id }),
    ]);
    const statuses = results.map((r) => (r.status === 'fulfilled' ? 200 : 409));
    expect(statuses.sort()).toEqual([200, 409]);

    const parentById = new Map(fake.state.pages.map((p) => [p.id, p.parent_id]));
    for (const id of [a.id, b.id]) {
      const seen = new Set<string>();
      let cur = parentById.get(id) ?? null;
      while (cur !== null) {
        expect(seen.has(cur)).toBe(false);
        seen.add(cur);
        cur = parentById.get(cur) ?? null;
      }
    }
  });

  it('never emits RLS-bypassing SQL, SET ROLE, session set_config, or pool.query', async () => {
    const fake = new FakePool({
      memberships: [{ workspace_id: W_MEMBER, user_id: U_A }],
      workspaces: [
        { id: W_MEMBER, name: 'Audit', slug: 'audit-ws', created_at: new Date(BASE_TIME) },
      ],
    });
    const store = createPostgresWorkspacePageStore({
      pool: fake.asPool(),
      workspaceIds: [W_MEMBER],
    });
    await store.createWorkspace(U_A, { name: 'Audit2', slug: 'audit-ws-2' });
    await store.listWorkspaces(U_A);
    await store.listPages(U_A, W_MEMBER);
    const p = await store.createPage(U_A, W_MEMBER, { title: 'Audit page' });
    await store.updatePage(U_A, p.id, { title: 'Audit renamed' });
    await store.deletePage(U_A, p.id);

    const allSql = fake.checkouts.flatMap((record) => record.queries.map((q) => q.sql));
    expect(allSql.length).toBeGreaterThan(20);
    for (const sql of allSql) {
      expect(sql).not.toMatch(/\bBYPASSRLS\b/i);
      expect(sql).not.toMatch(/\bSET\s+ROLE\b/i);
      expect(sql).not.toMatch(/\brow_security\s*=/i);
      if (/set_config/i.test(sql)) {
        expect(sql).toBe(SET_WORKSPACE_SQL);
      }
    }
    expect(fake.poolQueryCalls).toBe(0);
    expect(new NotNoteError('x', 'y').code).toBe('x');
  });
});

describe('PostgresWorkspacePageStore durable directory and cold-start routing', () => {
  const W_OTHER_PAGE = '77777777-7777-4777-8777-777777777777';
  const P_CHILD_MEMBER = '55555555-5555-4555-8555-555555555556';

  function seededPool(): FakePool {
    return new FakePool({
      workspaces: [
        { id: W_MEMBER, name: 'Alpha', slug: 'alpha-dir', created_at: new Date(BASE_TIME) },
        { id: W_VICTIM, name: 'Beta', slug: 'beta-dir', created_at: new Date(BASE_TIME + 1000) },
        { id: W_OTHER, name: 'Gamma', slug: 'gamma-dir', created_at: new Date(BASE_TIME + 2000) },
      ],
      memberships: [
        { workspace_id: W_MEMBER, user_id: U_A },
        { workspace_id: W_VICTIM, user_id: U_A },
        { workspace_id: W_OTHER, user_id: U_B },
      ],
      pages: [
        {
          workspace_id: W_MEMBER,
          id: P_MEMBER,
          title: 'Alpha root',
          parent_id: null,
          kind: 'page',
          created_at: new Date(BASE_TIME),
        },
        {
          workspace_id: W_MEMBER,
          id: P_CHILD_MEMBER,
          title: 'Alpha child',
          parent_id: P_MEMBER,
          kind: 'page',
          created_at: new Date(BASE_TIME + 10),
        },
        {
          workspace_id: W_VICTIM,
          id: P_VICTIM,
          title: 'Seeded victim-owned page',
          parent_id: null,
          kind: 'page',
          created_at: new Date(BASE_TIME + 20),
        },
        {
          workspace_id: W_OTHER,
          id: W_OTHER_PAGE,
          title: 'Bob-only secret title',
          parent_id: null,
          kind: 'page',
          created_at: new Date(BASE_TIME + 30),
        },
      ],
    });
  }

  it('lists all durable memberships on a cold store with zero workspaceIds or prior probes', async () => {
    const fake = seededPool();
    const coldStore = createPostgresWorkspacePageStore({ pool: fake.asPool() });

    const listed = await coldStore.listWorkspaces(U_A);
    expect(listed.map((w) => w.id)).toEqual([W_MEMBER, W_VICTIM]);

    fake.checkouts.length = 0;
    const coldOtherInstance = createPostgresWorkspacePageStore({ pool: fake.asPool() });
    const bobList = await coldOtherInstance.listWorkspaces(U_B);
    expect(bobList.map((w) => w.id)).toEqual([W_OTHER]);
    expect(bobList.map((w) => w.name).join(' ')).not.toContain('Alpha');
  });

  it('mutates and deletes cold pages on a brand-new instance without hints or warm-up and only probes matching workspace', async () => {
    const fake = seededPool();
    const firstInstance = createPostgresWorkspacePageStore({ pool: fake.asPool() });
    await firstInstance.listPages(U_A, W_VICTIM);
    const seededByFirst = await firstInstance.createPage(U_A, W_VICTIM, {
      title: 'Via instance 1',
    });

    fake.checkouts.length = 0;
    const coldSecondInstance = createPostgresWorkspacePageStore({ pool: fake.asPool() });

    const patched = await coldSecondInstance.updatePage(U_A, seededByFirst.id, {
      title: 'Cold patch from instance 2',
    });
    expect(patched.title).toBe('Cold patch from instance 2');
    expect(fake.state.pages.find((p) => p.id === seededByFirst.id)?.title).toBe(
      'Cold patch from instance 2',
    );
    let gucs = fake.checkouts.map((record) => record.queries[1]?.params[0]);
    expect(gucs).toEqual([DIRECTORY_LOOKUP_CONTEXT_ID, W_VICTIM]);
    expect(gucs).not.toContain(W_OTHER);
    expect(gucs).not.toContain(W_MEMBER);

    fake.checkouts.length = 0;
    await coldSecondInstance.deletePage(U_A, seededByFirst.id);
    gucs = fake.checkouts.map((record) => record.queries[1]?.params[0]);
    expect(gucs).toEqual([DIRECTORY_LOOKUP_CONTEXT_ID, W_VICTIM]);
    expect(fake.state.pages.some((p) => p.id === seededByFirst.id)).toBe(false);
    expect(fake.state.pageDirectory.some((row) => row.page_id === seededByFirst.id)).toBe(false);

    fake.checkouts.length = 0;
    const coldThirdInstance = createPostgresWorkspacePageStore({ pool: fake.asPool() });
    await expect(
      coldThirdInstance.updatePage(U_A, seededByFirst.id, { title: 'after delete' }),
    ).rejects.toMatchObject({ code: 'page_not_found' });
    expect(fake.checkouts).toHaveLength(1);
  });

  it('never lets page directory candidates bypass membership SQL for another user page', async () => {
    const fake = seededPool();
    const coldStore = createPostgresWorkspacePageStore({ pool: fake.asPool() });
    const before = structuredClone(fake.state.pages);

    await expect(
      coldStore.updatePage(U_A, W_OTHER_PAGE, { title: 'cross-tenant overwrite' }),
    ).rejects.toMatchObject({ code: 'page_not_found' });
    await expect(coldStore.deletePage(U_A, W_OTHER_PAGE)).rejects.toMatchObject({
      code: 'page_not_found',
    });

    expect(fake.state.pages).toEqual(before);
    const workspaceTxs = fake.checkouts.filter(
      (record) => domainSql(record)[0] !== undefined && !isDirectorySql(domainSql(record)[0] ?? ''),
    );
    expect(workspaceTxs).toHaveLength(2);
    for (const record of workspaceTxs) {
      expect(domainSql(record)).toEqual([normalizeSql(MEMBERSHIP_SQL)]);
    }
    assertTransactionShape(fake);
  });

  it('keeps non-RLS directory SELECTs inside workspace transactions and leaves stale directory rows harmless', async () => {
    const fake = seededPool();
    fake.state.membershipDirectory.push({ workspace_id: W_OTHER, user_id: U_A });

    const store = createPostgresWorkspacePageStore({ pool: fake.asPool() });
    const listed = await store.listWorkspaces(U_A);
    expect(listed.map((w) => w.id)).toEqual([W_MEMBER, W_VICTIM]);

    for (const record of fake.checkouts) {
      const domain = domainSql(record);
      if (domain.some(isDirectorySql)) {
        expect(record.queries[0]?.sql).toBe('BEGIN');
        expect(record.queries[1]?.sql).toBe(SET_WORKSPACE_SQL);
        expect(record.queries[1]?.params[0]).toBe(DIRECTORY_LOOKUP_CONTEXT_ID);
        expect(domain.every(isDirectorySql)).toBe(true);
      }
    }
    expect(fake.poolQueryCalls).toBe(0);
  });
});
