import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AccessLevel } from '@notnote/permissions';

/** Shared by `bulk-move.test.ts` and `workspace-pages.integration.ts` over HTTP. */
export interface BulkMoveCaseReply {
  readonly status: number;
  readonly json: unknown;
  readonly allow: string | null;
}
export type BulkMoveCaseCall = (
  user: string | null,
  method: string,
  path: string,
  body?: unknown,
  rawBody?: string,
) => Promise<BulkMoveCaseReply>;
export interface BulkMoveCasePage {
  readonly id: string;
  readonly parentId: string | null;
  readonly title?: string;
  readonly icon?: string | null;
}
export interface BulkMoveCaseEnv {
  readonly freshUser: () => string;
  readonly createWorkspace: (memberIds: readonly string[]) => Promise<string>;
  readonly createPage: (
    userId: string,
    ws: string,
    input: { title: string; parentId?: string | null; icon?: string | null },
  ) => Promise<BulkMoveCasePage>;
  readonly trash: (userId: string, pageId: string) => Promise<void>;
  readonly grant: (
    actorId: string,
    ws: string,
    pageId: string,
    targetId: string,
    level: AccessLevel,
  ) => Promise<void>;
  readonly listPages: (userId: string, ws: string) => Promise<readonly BulkMoveCasePage[]>;
  readonly call: BulkMoveCaseCall;
}

type CaseRun = (env: BulkMoveCaseEnv) => Promise<void>;
type Env = BulkMoveCaseEnv;

const pathFor = (ws: string): string => `/v1/workspaces/${ws}/pages/bulk-move`;
const mk = (
  env: Env,
  user: string,
  ws: string,
  title: string,
  parentId: string | null = null,
  icon: string | null = null,
) => env.createPage(user, ws, { title, parentId, icon });
const bulk = (env: Env, user: string | null, ws: string, pageIds: unknown, parentId: unknown) =>
  env.call(user, 'POST', pathFor(ws), { pageIds, parentId });

function codeOf(json: unknown): string | undefined {
  if (typeof json !== 'object' || json === null || !('error' in json)) return undefined;
  const { error } = json as { error: unknown };
  if (typeof error === 'string') return error;
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const { code } = error as { code: unknown };
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function assertAcyclic(pages: readonly BulkMoveCasePage[], label: string): void {
  const parents = new Map(pages.map((p) => [p.id, p.parentId] as const));
  for (const [start] of parents) {
    const seen = new Set<string>([start]);
    let cur = parents.get(start) ?? null;
    while (cur !== null) {
      assert.equal(seen.has(cur), false, `${label}: cycle at ${cur}`);
      seen.add(cur);
      cur = parents.get(cur) ?? null;
    }
  }
}

async function parentOf(env: Env, userId: string, ws: string, id: string) {
  const found = (await env.listPages(userId, ws)).find((p) => p.id === id);
  assert.ok(found !== undefined, `page ${id} should be listed for caller`);
  return found.parentId;
}

export const bulkMoveHttpCases: readonly (readonly [string, CaseRun])[] = [
  [
    'bulk move validates body shape, 1..100 raw IDs, auth, method and membership with zero writes',
    async (env) => {
      const owner = env.freshUser();
      const ws = await env.createWorkspace([owner]);
      const a = await mk(env, owner, ws, 'Stay');
      const path = pathFor(ws);
      const bodies: unknown[] = [
        { pageIds: Array.from({ length: 101 }, () => randomUUID()), parentId: null },
        { pageIds: Array.from({ length: 101 }, () => a.id), parentId: null },
        { pageIds: [], parentId: null },
        { pageIds: 'nope', parentId: null },
        { pageIds: ['not-a-uuid'], parentId: null },
        { pageIds: [a.id, 42], parentId: null },
        { pageIds: [a.id] },
        { pageIds: [a.id], parentId: 'bad' },
        { pageIds: [a.id], parentId: 7 },
        { pageIds: [a.id], parentId: null, extra: 1 },
        { pageIds: [a.id], parentId: null, title: 'Hack' },
      ];
      for (const body of bodies) {
        const r = await env.call(owner, 'POST', path, body);
        assert.equal(r.status, 400, JSON.stringify(r.json));
        assert.equal(codeOf(r.json), 'invalid_body');
      }
      const nonObj = await env.call(owner, 'POST', path, undefined, '[]');
      assert.equal(nonObj.status, 400);
      assert.equal(codeOf(nonObj.json), 'invalid_json');
      const badWs = await env.call(owner, 'POST', pathFor('bad-ws'), {
        pageIds: [a.id],
        parentId: null,
      });
      assert.equal(badWs.status, 400);
      assert.equal(codeOf(badWs.json), 'invalid_workspace_id');
      const wrongMethod = await env.call(owner, 'GET', path);
      assert.equal(wrongMethod.status, 405);
      assert.equal(wrongMethod.allow, 'POST');
      assert.equal(codeOf(wrongMethod.json), 'method_not_allowed');
      const noAuth = await bulk(env, null, ws, [a.id], null);
      assert.equal(noAuth.status, 401);
      assert.equal(codeOf(noAuth.json), 'invalid_token');
      const nonMember = await bulk(env, env.freshUser(), ws, [a.id], null);
      assert.equal(nonMember.status, 404);
      assert.equal(codeOf(nonMember.json), 'workspace_not_found');
      assert.equal(await parentOf(env, owner, ws, a.id), null);
    },
  ],
  [
    'bulk move target parent failures match single-move errors and read-only target skips',
    async (env) => {
      const owner = env.freshUser();
      const member = env.freshUser();
      const ws = await env.createWorkspace([owner, member]);
      const ws2 = await env.createWorkspace([owner, member]);
      const origin = await mk(env, owner, ws, 'Origin');
      const m = await mk(env, owner, ws, 'Movable', origin.id);
      const foreign = await mk(env, owner, ws2, 'Foreign');
      const secret = await mk(env, owner, ws, 'Secret');
      await env.grant(owner, ws, secret.id, member, 'none');
      const noneRoot = await mk(env, owner, ws, 'NoneRoot');
      await env.grant(owner, ws, noneRoot.id, member, 'none');
      const hiddenParent = await mk(env, owner, ws, 'HiddenP', noneRoot.id);

      for (const target of [randomUUID(), foreign.id, secret.id, hiddenParent.id]) {
        const one = await bulk(env, member, ws, [m.id], target);
        const single = await env.call(member, 'PATCH', `/v1/pages/${m.id}`, { parentId: target });
        assert.equal(one.status, single.status, `target ${target}: ${JSON.stringify(one.json)}`);
        assert.deepEqual(one.json, single.json);
        assert.equal(
          await parentOf(env, owner, ws, m.id),
          origin.id,
          'nothing moved on target error',
        );
      }
      const secretBulk = await bulk(env, member, ws, [m.id], secret.id);
      assert.equal(secretBulk.status, 403);
      assert.deepEqual(secretBulk.json, { error: 'forbidden' });

      const readParent = await mk(env, owner, ws, 'ReadP');
      await env.grant(owner, ws, readParent.id, member, 'read');
      assert.ok((await env.listPages(member, ws)).some((p) => p.id === readParent.id));
      const ro = await bulk(env, member, ws, [m.id], readParent.id);
      assert.equal(ro.status, 200);
      assert.deepEqual(ro.json, { moved: [], skipped: 1 });
      assert.equal(await parentOf(env, owner, ws, m.id), origin.id);
    },
  ],
  [
    'bulk move moves readable manageable pages, keeps title and icon, dedupes, and repeat gives moved empty',
    async (env) => {
      const owner = env.freshUser();
      const ws = await env.createWorkspace([owner]);
      const dest = await mk(env, owner, ws, 'Dest', null, '📁');
      const a = await mk(env, owner, ws, 'Alpha', null, '🚀');
      const b = await mk(env, owner, ws, 'Beta');
      const kid = await mk(env, owner, ws, 'Kid', a.id);
      const already = await mk(env, owner, ws, 'Already', dest.id);
      const ids = [a.id.toUpperCase(), a.id, b.id, already.id];

      const r1 = await bulk(env, owner, ws, ids, dest.id.toUpperCase());
      assert.equal(r1.status, 200);
      assert.deepEqual(r1.json, { moved: [a.id, b.id], skipped: 1 });
      const after1 = await env.listPages(owner, ws);
      const byId = new Map(after1.map((p) => [p.id, p] as const));
      assert.equal(byId.get(a.id)?.parentId, dest.id);
      assert.equal(byId.get(b.id)?.parentId, dest.id);
      assert.equal(byId.get(kid.id)?.parentId, a.id, 'unlisted child moves along with parent');
      assert.equal(byId.get(a.id)?.title, 'Alpha');
      assert.equal(byId.get(a.id)?.icon, '🚀');
      assertAcyclic(after1, 'after first bulk move');

      const r2 = await bulk(env, owner, ws, ids, dest.id.toUpperCase());
      assert.equal(r2.status, 200);
      assert.deepEqual(
        r2.json,
        { moved: [], skipped: 3 },
        'chosen repeat rule: moved empty on repeat',
      );
      const rRoot = await bulk(env, owner, ws, [a.id], null);
      assert.equal(rRoot.status, 200);
      assert.deepEqual(rRoot.json, { moved: [a.id], skipped: 0 });
      assert.equal(await parentOf(env, owner, ws, a.id), null);
    },
  ],
  [
    'bulk move skips unreadable, list-hidden, trashed, self, cross-workspace and unknown IDs',
    async (env) => {
      const owner = env.freshUser();
      const member = env.freshUser();
      const ws = await env.createWorkspace([owner, member]);
      const ws2 = await env.createWorkspace([owner]);
      const dest = await mk(env, owner, ws, 'Dest');
      const okPage = await mk(env, owner, ws, 'OK');
      const hidden = await mk(env, owner, ws, 'Hidden');
      await env.grant(owner, ws, hidden.id, member, 'none');
      const noneRoot = await mk(env, owner, ws, 'NoneRoot');
      await env.grant(owner, ws, noneRoot.id, member, 'none');
      const grantedKid = await mk(env, owner, ws, 'GrantedKid', noneRoot.id);
      await env.grant(owner, ws, grantedKid.id, member, 'manage');
      const trashed = await mk(env, owner, ws, 'Trashed');
      const trashKid = await mk(env, owner, ws, 'TrashKid', trashed.id);
      await env.trash(owner, trashed.id);
      const foreign = await mk(env, owner, ws2, 'Foreign');

      const visibleIds = new Set((await env.listPages(member, ws)).map((p) => p.id));
      assert.ok(!visibleIds.has(hidden.id) && !visibleIds.has(grantedKid.id));
      assert.ok(visibleIds.has(okPage.id) && visibleIds.has(dest.id));

      const pageIds = [
        okPage.id,
        hidden.id,
        grantedKid.id,
        trashed.id,
        trashKid.id,
        dest.id,
        foreign.id,
        randomUUID(),
        okPage.id.toUpperCase(),
      ];
      const r = await bulk(env, member, ws, pageIds, dest.id);
      assert.equal(r.status, 200);
      assert.deepEqual(r.json, { moved: [okPage.id], skipped: 7 });
      assert.equal(await parentOf(env, owner, ws, okPage.id), dest.id);
      assert.equal(await parentOf(env, owner, ws, dest.id), null);
      assert.equal(await parentOf(env, owner, ws2, foreign.id), null, 'other workspace untouched');
    },
  ],
  [
    'bulk move skips self and descendant cycles and never cycles when parent and child move together',
    async (env) => {
      const owner = env.freshUser();
      const ws = await env.createWorkspace([owner]);
      const dest = await mk(env, owner, ws, 'Dest');
      const rootA = await mk(env, owner, ws, 'A');
      const kidB = await mk(env, owner, ws, 'B', rootA.id);
      const grandC = await mk(env, owner, ws, 'C', kidB.id);

      const descTarget = await bulk(env, owner, ws, [rootA.id, rootA.id], grandC.id);
      assert.equal(descTarget.status, 200);
      assert.deepEqual(descTarget.json, { moved: [], skipped: 1 }, 'duplicates counted once');
      const selfAndDesc = await bulk(env, owner, ws, [rootA.id, kidB.id], kidB.id);
      assert.equal(selfAndDesc.status, 200);
      assert.deepEqual(selfAndDesc.json, { moved: [], skipped: 2 });
      assert.equal(await parentOf(env, owner, ws, rootA.id), null);

      const together = await bulk(env, owner, ws, [rootA.id, kidB.id], dest.id);
      assert.equal(together.status, 200);
      assert.deepEqual(together.json, { moved: [rootA.id, kidB.id], skipped: 0 });
      const after = await env.listPages(owner, ws);
      assert.equal(after.find((p) => p.id === rootA.id)?.parentId, dest.id);
      assert.equal(after.find((p) => p.id === kidB.id)?.parentId, dest.id);
      assert.equal(after.find((p) => p.id === grandC.id)?.parentId, kidB.id);
      assertAcyclic(after, 'parent and child moved together');
    },
  ],
  [
    'bulk move to a trashed target parent skips every unique page without failing the call',
    async (env) => {
      const owner = env.freshUser();
      const ws = await env.createWorkspace([owner]);
      const p1 = await mk(env, owner, ws, 'P1');
      const p2 = await mk(env, owner, ws, 'P2');
      const tr = await mk(env, owner, ws, 'TrashRoot');
      const inner = await mk(env, owner, ws, 'Inner', tr.id);
      await env.trash(owner, tr.id);
      for (const target of [tr.id, inner.id]) {
        const r = await bulk(env, owner, ws, [p1.id, p2.id, p1.id], target);
        assert.equal(r.status, 200);
        assert.deepEqual(r.json, { moved: [], skipped: 2 });
      }
      assert.equal(await parentOf(env, owner, ws, p1.id), null);
      assert.equal(await parentOf(env, owner, ws, p2.id), null);
    },
  ],
  [
    'bulk move counts read/edit-only targets and manager-losing moves in skipped but moves the rest',
    async (env) => {
      const owner = env.freshUser();
      const member = env.freshUser();
      const ws = await env.createWorkspace([owner, member]);
      const dest = await mk(env, owner, ws, 'Dest');
      const readOnly = await mk(env, owner, ws, 'RO');
      await env.grant(owner, ws, readOnly.id, member, 'read');
      const editOnly = await mk(env, owner, ws, 'EO');
      await env.grant(owner, ws, editOnly.id, member, 'edit');
      const okPage = await mk(env, owner, ws, 'OK');
      const visible = new Set((await env.listPages(member, ws)).map((p) => p.id));
      assert.ok(visible.has(readOnly.id) && visible.has(editOnly.id) && visible.has(okPage.id));

      const r1 = await bulk(env, member, ws, [readOnly.id, editOnly.id, okPage.id], dest.id);
      assert.equal(r1.status, 200);
      assert.deepEqual(r1.json, { moved: [okPage.id], skipped: 2 });
      assert.equal(await parentOf(env, owner, ws, readOnly.id), null);
      assert.equal(await parentOf(env, owner, ws, editOnly.id), null);

      // `edit` on destEdit passes canWriteUnderParent, yet moving drops member to edit -> 409 -> skipped.
      const destEdit = await mk(env, owner, ws, 'DestEdit');
      await env.grant(owner, ws, destEdit.id, member, 'edit');
      const freePage = await mk(env, owner, ws, 'Free');
      const r2 = await bulk(env, member, ws, [freePage.id], destEdit.id);
      assert.equal(r2.status, 200);
      assert.deepEqual(r2.json, { moved: [], skipped: 1 });
      assert.equal(await parentOf(env, owner, ws, freePage.id), null);
    },
  ],
  [
    'overlapping concurrent bulk move HTTP calls never deadlock and keep an acyclic tree',
    async (env) => {
      const owner = env.freshUser();
      const ws = await env.createWorkspace([owner]);
      const t1 = await mk(env, owner, ws, 'T1');
      const t2 = await mk(env, owner, ws, 'T2');
      const leaves: string[] = [];
      for (let i = 0; i < 12; i += 1)
        leaves.push((await mk(env, owner, ws, `L${i}`, i % 2 === 0 ? t1.id : t2.id)).id);
      const targets: (string | null)[] = [t1.id, t2.id, null];
      const calls = Array.from({ length: 12 }, (_, k) => {
        const pageIds = [...Array.from({ length: 5 }, (_, j) => leaves[(k + j) % leaves.length]!)];
        pageIds.push(pageIds[0]!);
        const uniqueCount = new Set(pageIds).size;
        return bulk(env, owner, ws, pageIds, targets[k % targets.length] ?? null).then((r) => ({
          r,
          uniqueCount,
        }));
      });
      for (const { r, uniqueCount } of await Promise.all(calls)) {
        assert.equal(r.status, 200, JSON.stringify(r.json));
        assert.ok(typeof r.json === 'object' && r.json !== null);
        const { moved, skipped } = r.json as { moved?: unknown; skipped?: unknown };
        assert.ok(Array.isArray(moved) && moved.every((x) => typeof x === 'string'));
        assert.ok(typeof skipped === 'number' && Number.isInteger(skipped));
        assert.equal(moved.length + skipped, uniqueCount);
        assert.deepEqual(Object.keys(r.json as object).sort(), ['moved', 'skipped']);
      }
      const after = await env.listPages(owner, ws);
      assertAcyclic(after, 'after overlapping concurrent calls');
      assert.equal(after.find((p) => p.id === t1.id)?.parentId, null);
      assert.equal(after.find((p) => p.id === t2.id)?.parentId, null);
    },
  ],
];
