/**
 * Shared by `page-duplicate.test.ts` (in-memory HTTP) and `workspace-pages.integration.ts`
 * (Postgres RLS HTTP), so both stores copy subtrees, skips, limits and trash identically.
 */
import { randomUUID } from 'node:crypto';

export interface DupPage {
  readonly id: string;
  readonly title: string;
  readonly parentId: string | null;
  readonly kind: string;
  readonly icon: string | null;
  readonly cover: string | null;
}
export type DupResult = DupPage & { readonly copiedPageIds: string[]; readonly skipped: number };
export interface DupReply {
  readonly status: number;
  readonly json: unknown;
  readonly allow: string | null;
}
export type DupCall = (
  user: string,
  method: string,
  path: string,
  body?: unknown,
  rawBody?: string,
) => Promise<DupReply>;
export interface DupAssert {
  eq(actual: unknown, expected: unknown, label?: string): void;
  ok(value: boolean, label: string): void;
}
export interface DupUsers {
  readonly owner: string;
  readonly member: string;
  readonly outsider: string;
}

const b64 = (text: string): string => Buffer.from(text).toString('base64');
const COVER = 'https://example.com/cover.png';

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

function helpers(call: DupCall, a: DupAssert, owner: string) {
  const ok = async (
    user: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> => {
    const res = await call(user, method, path, body);
    a.ok(res.status < 300, `${method} ${path} -> ${res.status} ${JSON.stringify(res.json)}`);
    return res.json;
  };
  const makeWs = async (member?: string): Promise<string> => {
    const ws = (await ok(owner, 'POST', '/v1/workspaces', {
      name: 'Dup WS',
      slug: `dup-${randomUUID()}`,
    })) as { id: string };
    if (member !== undefined && member !== owner) {
      await ok(member, 'POST', '/v1/workspaces', { name: 'Boot', slug: `boot-${randomUUID()}` });
      await ok(owner, 'POST', `/v1/workspaces/${ws.id}/members`, { userId: member });
    }
    return ws.id;
  };
  const makePage = async (
    user: string,
    ws: string,
    title: string,
    parentId: string | null = null,
    extra: Record<string, unknown> = {},
  ): Promise<DupPage> =>
    (await ok(user, 'POST', `/v1/workspaces/${ws}/pages`, {
      title,
      ...(parentId === null ? {} : { parentId }),
      ...extra,
    })) as DupPage;
  const listPages = async (user: string, ws: string): Promise<DupPage[]> =>
    (await ok(user, 'GET', `/v1/workspaces/${ws}/pages`)) as DupPage[];
  const putGrant = async (ws: string, pid: string, uid: string, level: string): Promise<void> => {
    const res = await call(owner, 'PUT', `/v1/workspaces/${ws}/pages/${pid}/grants/${uid}`, {
      level,
    });
    a.eq(res.status, 200, `grant ${level}: ${JSON.stringify(res.json)}`);
  };
  const append = async (user: string, ws: string, pid: string, texts: readonly string[]) => {
    for (const t of texts)
      a.eq(
        (await call(user, 'POST', `/v1/workspaces/${ws}/pages/${pid}/updates`, { update: b64(t) }))
          .status,
        201,
      );
  };
  const updatePayloads = async (user: string, ws: string, pid: string): Promise<string[]> => {
    const body = (await ok(user, 'GET', `/v1/workspaces/${ws}/pages/${pid}/updates`)) as {
      updates: { update: string }[];
    };
    return body.updates.map((item) => item.update);
  };
  const dup = (user: string, ws: string, pid: string, body?: unknown, rawBody?: string) =>
    call(user, 'POST', `/v1/workspaces/${ws}/pages/${pid}/duplicate`, body, rawBody);
  return { ok, makeWs, makePage, listPages, putGrant, append, updatePayloads, dup };
}

export async function runDuplicateSubtreeCases(
  call: DupCall,
  a: DupAssert,
  users: DupUsers,
): Promise<void> {
  const h = helpers(call, a, users.owner);
  const ws = await h.makeWs(users.member);
  const parent = await h.makePage(users.owner, ws, 'Parent');
  const orig = await h.makePage(users.owner, ws, 'Plan', parent.id, { icon: '🚀', cover: COVER });
  const c1 = await h.makePage(users.owner, ws, 'C1', orig.id, { icon: '🌱' });
  const c2 = await h.makePage(users.owner, ws, 'C2', orig.id);
  const c3 = await h.makePage(users.owner, ws, 'C3', orig.id);
  const g1 = await h.makePage(users.owner, ws, 'G1', c1.id, { cover: COVER });
  const gg1 = await h.makePage(users.owner, ws, 'GG1', g1.id);
  const g3 = await h.makePage(users.owner, ws, 'G3', c3.id);
  const sourceIds = [orig.id, c1.id, g1.id, gg1.id, c2.id, c3.id, g3.id];
  await h.append(users.owner, ws, orig.id, ['one', 'two']);
  await h.append(users.owner, ws, c1.id, ['c1-a']);
  await h.append(users.owner, ws, g1.id, ['g1-a', 'g1-b']);
  await h.append(users.owner, ws, g3.id, ['g3-a']);
  const sourcePayloads: string[][] = [];
  for (const id of sourceIds) sourcePayloads.push(await h.updatePayloads(users.owner, ws, id));

  const favBase = `/v1/workspaces/${ws}/favorites`;
  for (const u of [users.owner, users.member]) await h.ok(u, 'PUT', `${favBase}/${orig.id}`);
  const threadBase = (pid: string) => `/v1/workspaces/${ws}/pages/${pid}/threads`;
  for (const pid of [orig.id, c1.id])
    await h.ok(users.owner, 'POST', threadBase(pid), {
      parts: [{ type: 'text', text: 'keep me' }],
    });

  const beforeList = await h.listPages(users.owner, ws);
  const beforeIds = new Set(beforeList.map((p) => p.id));
  const origBefore = beforeList.find((p) => p.id === orig.id);

  const res = await h.dup(users.owner, ws, orig.id);
  a.eq(res.status, 201, JSON.stringify(res.json));
  const copy = res.json as DupResult;
  a.eq(Object.keys(copy).sort(), [
    'copiedPageIds',
    'cover',
    'icon',
    'id',
    'kind',
    'parentId',
    'skipped',
    'title',
  ]);
  a.eq(
    [copy.title, copy.icon, copy.cover, copy.parentId, copy.kind, copy['skipped']],
    ['Plan', '🚀', COVER, parent.id, 'page', 0],
  );
  a.ok(copy.id !== orig.id, 'copy has a new id');
  a.eq(copy.copiedPageIds[0], copy.id);
  a.eq(copy.copiedPageIds.length, 7);
  a.eq(new Set(copy.copiedPageIds).size, 7);

  const afterList = await h.listPages(users.owner, ws);
  a.eq(
    new Set(afterList.filter((p) => !beforeIds.has(p.id)).map((p) => p.id)),
    new Set(copy.copiedPageIds),
  );
  const kidsOf = (pid: string) => afterList.filter((p) => p.parentId === pid).map((p) => p.id);
  a.eq(
    kidsOf(copy.id).map((id) => afterList.find((p) => p.id === id)?.title),
    ['C1', 'C2', 'C3'],
  );
  const [kc1 = '', kc2 = '', kc3 = ''] = kidsOf(copy.id);
  const kg1 = kidsOf(kc1)[0] ?? '';
  const kgg = kidsOf(kg1)[0] ?? '';
  const kg3 = kidsOf(kc3)[0] ?? '';
  a.eq(copy.copiedPageIds, [copy.id, kc1, kg1, kgg, kc2, kc3, kg3]);
  const byId = new Map(afterList.map((p) => [p.id, p]));
  a.eq(
    copy.copiedPageIds.map((id) => byId.get(id)?.title),
    ['Plan', 'C1', 'G1', 'GG1', 'C2', 'C3', 'G3'],
  );
  a.eq(byId.get(kg1)?.cover, COVER);

  for (const [index, copyId] of copy.copiedPageIds.entries()) {
    const got = (await h.ok(
      users.owner,
      'GET',
      `/v1/workspaces/${ws}/pages/${copyId}/updates`,
    )) as { updates: { seq: string; update: string }[] };
    a.eq(
      got.updates.map((u) => u.update),
      sourcePayloads[index] ?? [],
      `content of copy ${index}`,
    );
    a.eq(
      got.updates.map((u) => u.seq),
      got.updates.map((_, i) => String(i + 1)),
      'fresh seq from 1',
    );
  }
  a.eq(
    (await h.listPages(users.owner, ws)).find((p) => p.id === orig.id),
    origBefore,
  );
  for (const [index, id] of sourceIds.entries())
    a.eq(
      await h.updatePayloads(users.owner, ws, id),
      sourcePayloads[index],
      'original content unchanged',
    );

  for (const u of [users.owner, users.member]) {
    const favs = (await h.ok(u, 'GET', favBase)) as { favorites: DupPage[] };
    a.eq(
      favs.favorites.map((p) => p.id),
      [orig.id],
      'favorites not copied',
    );
  }
  for (const pid of [copy.id, kc1 ?? '']) {
    const threads = (await h.ok(users.owner, 'GET', threadBase(pid))) as { threads: unknown[] };
    a.eq(threads.threads, [], 'comments not copied');
  }
  a.eq(
    ((await h.ok(users.owner, 'GET', threadBase(orig.id))) as { threads: unknown[] }).threads
      .length,
    1,
  );

  const noKidsRes = await h.dup(users.owner, ws, orig.id, { includeChildren: false });
  a.eq(noKidsRes.status, 201);
  const noKids = noKidsRes.json as DupResult;
  a.eq([noKids.copiedPageIds, noKids['skipped'], noKids.parentId], [[noKids.id], 0, parent.id]);
  a.eq(await h.updatePayloads(users.owner, ws, noKids.id), sourcePayloads[0]);
  a.eq(((await h.dup(users.owner, ws, orig.id, {})).json as DupResult).copiedPageIds.length, 7);

  const rootPage = await h.makePage(users.owner, ws, 'RootOriginal');
  await h.makePage(users.owner, ws, 'RootChild', rootPage.id);
  const rootCopy = (await h.dup(users.owner, ws, rootPage.id, { includeChildren: true }))
    .json as DupResult;
  a.eq([rootCopy.parentId, rootCopy.copiedPageIds.length], [null, 2]);
}

export async function runDuplicateAccessAndTrashCases(
  call: DupCall,
  a: DupAssert,
  users: DupUsers,
): Promise<void> {
  const h = helpers(call, a, users.owner);
  const ws = await h.makeWs(users.member);
  const container = await h.makePage(users.owner, ws, 'Container');
  const orig = await h.makePage(users.owner, ws, 'Orig', container.id);
  await h.putGrant(ws, container.id, users.member, 'edit');
  await h.putGrant(ws, orig.id, users.member, 'read');
  const open = await h.makePage(users.owner, ws, 'Open', orig.id);
  await h.append(users.owner, ws, open.id, ['open-body']);
  await h.makePage(users.owner, ws, 'SubOpen', open.id);
  const secret = await h.makePage(users.owner, ws, 'Secret', orig.id);
  const underSecret = await h.makePage(users.owner, ws, 'UnderSecret', secret.id);
  await h.putGrant(ws, secret.id, users.member, 'none');
  await h.putGrant(ws, underSecret.id, users.member, 'edit');
  const talk = await h.makePage(users.owner, ws, 'Talk', orig.id);
  await h.putGrant(ws, talk.id, users.member, 'comment');
  await h.append(users.owner, ws, talk.id, ['talk-body']);
  const alsoSecret = await h.makePage(users.owner, ws, 'AlsoSecret', orig.id);
  await h.putGrant(ws, alsoSecret.id, users.member, 'none');

  const listPath = `/v1/workspaces/${ws}/pages`;
  const beforeOwnerCount = (await h.listPages(users.owner, ws)).length;
  const res = await h.dup(users.member, ws, orig.id);
  a.eq(res.status, 201, JSON.stringify(res.json));
  const copy = res.json as DupResult;
  a.eq([copy.parentId, copy['skipped'], copy.copiedPageIds.length], [container.id, 2, 4]);
  const ownerPages = await h.listPages(users.owner, ws);
  a.eq(ownerPages.length - beforeOwnerCount, 4, 'only readable subtree copied');
  a.eq(
    ownerPages.filter((p) => p.parentId === copy.id).map((p) => p.title),
    ['Open', 'Talk'],
  );
  const memberList = await h.listPages(users.member, ws);
  a.eq(
    memberList.some(
      (p) => p.title === 'Secret' || p.title === 'AlsoSecret' || p.title === 'UnderSecret',
    ),
    false,
  );
  for (const kid of ownerPages.filter((p) => p.parentId === copy.id).map((p) => p.id)) {
    const got = (await h.ok(users.member, 'GET', `/v1/workspaces/${ws}/pages/${kid}/updates`)) as {
      updates: { update: string }[];
    };
    a.eq(got.updates.length, 1, 'child content copied and readable by member');
  }

  await h.putGrant(ws, container.id, users.member, 'read');
  const countBeforeRefuse = (await h.listPages(users.owner, ws)).length;
  const dupRefused = await h.dup(users.member, ws, orig.id);
  const postRefused = await call(users.member, 'POST', listPath, {
    title: 'x',
    parentId: container.id,
  });
  a.eq([dupRefused.status, codeOf(dupRefused.json)], [403, 'forbidden']);
  a.eq(
    [dupRefused.status, dupRefused.json],
    [postRefused.status, postRefused.json],
    'same refusal as POST /pages',
  );
  a.eq((await h.listPages(users.owner, ws)).length, countBeforeRefuse, 'nothing written');
  await h.putGrant(ws, container.id, users.member, 'edit');

  const missing = await h.dup(users.owner, ws, randomUUID());
  a.eq(missing.status, 404);
  a.eq(codeOf(missing.json), 'page_not_found');
  const trashed = await h.makePage(users.owner, ws, 'ToTrash', container.id);
  const insideTrash = await h.makePage(users.owner, ws, 'InsideTrash', trashed.id);
  await h.ok(users.owner, 'POST', `/v1/pages/${trashed.id}/trash`);
  for (const [user, id] of [
    [users.owner, trashed.id],
    [users.member, trashed.id],
    [users.owner, insideTrash.id],
    [users.member, secret.id],
  ] as const) {
    const r = await h.dup(user, ws, id);
    a.eq([r.status, r.json], [missing.status, missing.json], 'trash/denied identical to missing');
  }
  const deniedRoot = await h.makePage(users.owner, ws, 'DeniedRoot');
  await h.putGrant(ws, deniedRoot.id, users.member, 'none');
  const deniedRes = await h.dup(users.member, ws, deniedRoot.id);
  a.eq([deniedRes.status, deniedRes.json], [missing.status, missing.json]);

  const nonMemberDup = await h.dup(users.outsider, ws, orig.id);
  const nonMemberPost = await call(users.outsider, 'POST', listPath, { title: 'x' });
  a.eq([nonMemberDup.status, codeOf(nonMemberDup.json)], [404, 'workspace_not_found']);
  a.eq([nonMemberDup.status, nonMemberDup.json], [nonMemberPost.status, nonMemberPost.json]);

  const otherWs = (await h.ok(users.outsider, 'POST', '/v1/workspaces', {
    name: 'Other',
    slug: `other-${randomUUID()}`,
  })) as { id: string };
  const foreign = await h.makePage(users.outsider, otherWs.id, 'Foreign');
  a.eq((await h.dup(users.owner, otherWs.id, foreign.id)).status, 404);
  a.eq((await h.dup(users.owner, ws, foreign.id)).json, missing.json);
}

export async function runDuplicateLimitAndBodyCases(
  call: DupCall,
  a: DupAssert,
  users: DupUsers,
): Promise<void> {
  const h = helpers(call, a, users.owner);
  const ws = await h.makeWs();
  const big = await h.makePage(users.owner, ws, 'Big');
  const childIds: string[] = [];
  for (let i = 0; i < 500; i += 1)
    childIds.push((await h.makePage(users.owner, ws, `k${i}`, big.id)).id);
  const countBefore = (await h.listPages(users.owner, ws)).length;

  const over = await h.dup(users.owner, ws, big.id, {});
  a.eq([over.status, codeOf(over.json)], [400, 'duplicate_limit_exceeded']);
  a.eq((await h.listPages(users.owner, ws)).length, countBefore, '501 pages writes nothing');
  const onlyRoot = (await h.dup(users.owner, ws, big.id, { includeChildren: false }))
    .json as DupResult;
  a.eq(onlyRoot.copiedPageIds, [onlyRoot.id]);

  const removedId = childIds[0];
  if (removedId === undefined) throw new Error('Expected seeded child');
  await h.ok(users.owner, 'DELETE', `/v1/pages/${removedId}`);
  const sourceKids = (await h.listPages(users.owner, ws)).filter((p) => p.parentId === big.id);
  a.eq(sourceKids.length, 499);
  const exact = await h.dup(users.owner, ws, big.id);
  a.eq(exact.status, 201, JSON.stringify(exact.json));
  const exactJson = exact.json as DupResult;
  a.eq([exactJson.copiedPageIds.length, exactJson['skipped']], [500, 0]);
  a.eq(
    (await h.listPages(users.owner, ws))
      .filter((p) => p.parentId === exactJson.id)
      .map((p) => p.title),
    sourceKids.map((p) => p.title),
    'children in list order',
  );

  const small = await h.makePage(users.owner, ws, 'Small');
  const dupPath = `/v1/workspaces/${ws}/pages/${small.id}/duplicate`;
  const badBodies = [
    '{"includeChildren":"false"}',
    '{"includeChildren":null}',
    '{"includeChildren":1}',
    '[]',
    'null',
    '"x"',
    '123',
    '{broken',
    '   ',
  ];
  const beforeBad = (await h.listPages(users.owner, ws)).length;
  for (const raw of badBodies) {
    const r = await h.dup(users.owner, ws, small.id, undefined, raw);
    a.eq([r.status, codeOf(r.json)], [400, 'invalid_body'], raw);
  }
  a.eq((await h.listPages(users.owner, ws)).length, beforeBad);
  a.eq((await h.dup(users.owner, ws, small.id, { includeChildren: true, extra: 1 })).status, 201);

  for (const method of ['GET', 'PATCH', 'PUT', 'DELETE']) {
    const r = await call(users.owner, method, dupPath);
    a.eq([r.status, r.allow, codeOf(r.json)], [405, 'POST', 'method_not_allowed'], method);
  }
  a.eq(
    codeOf(
      (await call(users.owner, 'POST', `/v1/workspaces/nope/pages/${small.id}/duplicate`)).json,
    ),
    'invalid_workspace_id',
  );
  a.eq(
    codeOf((await call(users.owner, 'POST', `/v1/workspaces/${ws}/pages/nope/duplicate`)).json),
    'invalid_page_id',
  );
}
