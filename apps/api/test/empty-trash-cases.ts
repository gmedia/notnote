/** Sends one request as a stub user; shares the story of `POST .../trash/empty` across both stores. */
export type EmptyTrashCall = (
  user: string,
  method: string,
  path: string,
  body?: unknown,
) => Promise<{ readonly status: number; readonly json: unknown }>;

export interface EmptyTrashUsers {
  readonly owner: string;
  readonly member: string;
  readonly outsider: string;
}

type Same = (actual: unknown, expected: unknown, label: string) => void;
type PageShape = { readonly id: string };
type TrashShape = { readonly id: string };

export async function runEmptyTrashCases(
  call: EmptyTrashCall,
  { owner, member, outsider }: EmptyTrashUsers,
  same: Same,
): Promise<void> {
  const code = async (user: string, method: string, path: string, body?: unknown) => {
    const { status, json } = await call(user, method, path, body);
    if (status < 400) return status;
    const { error } = json as { error: string | { code: string } };
    return `${status} ${typeof error === 'string' ? error : error.code}`;
  };
  const workspace = async (user: string, slug: string): Promise<string> => {
    const { status, json } = await call(user, 'POST', '/v1/workspaces', { name: slug, slug });
    same(status, 201, `workspace ${slug}`);
    return (json as PageShape).id;
  };
  await workspace(member, `empty-m-${member.slice(0, 8)}`);
  await workspace(outsider, `empty-o-${outsider.slice(0, 8)}`);
  const ws = await workspace(owner, `empty-w-${owner.slice(0, 8)}`);
  const base = `/v1/workspaces/${ws}`;
  const path = `${base}/trash/empty`;
  const missing = '404 page_not_found';
  const forbidden = '404 workspace_not_found';
  const unknownWs = '00000000-0000-4000-8000-00000000dead';
  same(await code(owner, 'POST', `${base}/members`, { userId: member }), 201, 'add member');

  const make = async (title: string, parentId: string | null = null): Promise<string> => {
    const { status, json } = await call(owner, 'POST', `${base}/pages`, { title, parentId });
    same(status, 201, `make ${title}`);
    return (json as PageShape).id;
  };
  const trash = async (id: string, user = owner) =>
    same(await code(user, 'POST', `/v1/pages/${id}/trash`), 204, `trash ${id}`);
  const grant = (pageId: string, level: string) =>
    code(owner, 'PUT', `${base}/pages/${pageId}/grants/${member}`, { level });
  const grantOk = async (pageId: string, level: string) =>
    same(await grant(pageId, level), 200, `grant ${level}`);
  const ids = (rows: readonly PageShape[]) => rows.map(({ id }) => id).sort();
  const sorted = (values: readonly string[]) => [...values].sort();
  const listed = async (user: string) =>
    ids(((await call(user, 'GET', `${base}/trash`)).json as { pages: TrashShape[] }).pages);
  const live = async (user: string) =>
    ids((await call(user, 'GET', `${base}/pages`)).json as PageShape[]);
  const gone = (id: string) => code(owner, 'POST', `/v1/pages/${id}/restore`);
  const empty = async (user: string) => {
    const { status, json } = await call(user, 'POST', path);
    same(status, 200, `empty status: ${JSON.stringify(json)}`);
    return json;
  };

  // Route, method, workspace ID, tenant and empty-trash limits.
  for (const method of ['GET', 'PUT', 'PATCH', 'DELETE'])
    same(await code(owner, method, path), '405 method_not_allowed', method);
  same(await code(owner, 'POST', `${base}/trash`), '405 method_not_allowed', 'GET-only');
  same(
    await code(owner, 'POST', '/v1/workspaces/nope/trash/empty'),
    '400 invalid_workspace_id',
    'id',
  );
  same(await code(outsider, 'POST', path), forbidden, 'non-member');
  same(
    await code(owner, 'POST', `/v1/workspaces/${unknownWs}/trash/empty`),
    forbidden,
    'unknown ws',
  );
  same(await empty(owner), { deleted: 0, skipped: 0 }, 'already empty');

  // Tops only: B has its own entry inside A's trash; A and Solo are deletion tops, all 3 counted.
  const liveRoot = await make('Live root');
  const liveChild = await make('Live child', liveRoot);
  const a = await make('A');
  const b = await make('B', a);
  const c = await make('C', b);
  const b2 = await make('B2', b);
  const solo = await make('Solo');
  await make('Solo kid', solo);
  for (const id of [liveRoot, a, solo])
    same(await code(owner, 'PUT', `${base}/favorites/${id}`), 204, 'favorite');
  await trash(b);
  await trash(a);
  await trash(solo);
  same(await listed(owner), sorted([a, b, solo]), 'tops plus nested entry listed');
  same(await empty(owner), { deleted: 3, skipped: 0 }, 'tops deleted once, all entries counted');
  same(await listed(owner), [], 'trash is empty');
  same(await live(owner), sorted([liveRoot, liveChild]), 'live tree untouched');
  const favs = ((await call(owner, 'GET', `${base}/favorites`)).json as { favorites: PageShape[] })
    .favorites;
  same(
    favs.map(({ id }) => id),
    [liveRoot],
    'deleted favorites gone, live stays',
  );
  for (const id of [a, b, c, b2, solo]) same(await gone(id), missing, 'gone for good');
  same(await empty(owner), { deleted: 0, skipped: 0 }, 'repeat is zero and zero');

  // Only a subpage is listed while its parent is live: the subpage is a top of the trash.
  const parent = await make('Live parent');
  const sub = await make('Trashed sub', parent);
  const subKid = await make('Trashed sub kid', sub);
  await trash(sub);
  same(await listed(owner), [sub], 'only the subpage is listed');
  same(await empty(owner), { deleted: 1, skipped: 0 }, 'subpage top deleted');
  same(await live(owner), sorted([liveRoot, liveChild, parent]), 'live parent never deleted');
  for (const id of [sub, subKid]) same(await gone(id), missing, 'subpage gone');

  // Trashed parent hidden by `read` stays; its subpage listed for member goes without it.
  const pRoot = await make('Parent entry');
  const pSub = await make('Sub entry', pRoot);
  await grantOk(pSub, 'manage');
  await grantOk(pRoot, 'read');
  await trash(pSub);
  await trash(pRoot);
  same(await listed(member), [pSub], 'member sees only the subpage entry');
  const memberEmpty = await call(member, 'POST', path);
  same(memberEmpty.status, 200, 'member empty status');
  same(memberEmpty.json, { deleted: 1, skipped: 1 }, 'member deletes sub entry, skips parent');
  same(JSON.stringify(memberEmpty.json).includes(pRoot), false, 'skipped parent not reported');
  same(await listed(member), [], 'skipped parent still unlisted for member');
  same(await listed(owner), [pRoot], 'unlisted parent entry stays');
  same(await gone(pSub), missing, 'sub entry gone');
  same(await empty(owner), { deleted: 1, skipped: 0 }, 'owner empties remaining entry');

  // Entries with `edit` or `none` on the entry are not listed in GET /trash, but count in skipped.
  const editEntry = await make('Edit entry');
  const noneEntry = await make('None entry');
  await grantOk(editEntry, 'edit');
  await grantOk(noneEntry, 'none');
  await trash(editEntry);
  await trash(noneEntry);
  same(await listed(member), [], 'entries below manage are not listed');
  const nonManageEmpty = await call(member, 'POST', path);
  same(nonManageEmpty.status, 200, 'non-manage skip is a 200');
  same(nonManageEmpty.json, { deleted: 0, skipped: 2 }, 'edit and none entries counted in skipped');
  const nonManageText = JSON.stringify(nonManageEmpty.json);
  same(nonManageText.includes(editEntry) || nonManageText.includes(noneEntry), false, 'no IDs');
  same(await listed(owner), sorted([editEntry, noneEntry]), 'non-manage entries stay in trash');
  same(await empty(owner), { deleted: 2, skipped: 0 }, 'owner deletes non-manage entries');

  // A non-manageable nested entry under a manageable top makes the whole top skip and counts both.
  const outer = await make('Outer entry');
  const inner = await make('Inner entry', outer);
  await grantOk(inner, 'read');
  await trash(inner);
  await trash(outer);
  same(await listed(member), [outer], 'member lists only outer');
  same(await empty(member), { deleted: 0, skipped: 2 }, 'skipped top group counts outer and inner');
  same(await listed(member), [outer], 'outer stays after skipped group');
  same(await listed(owner), sorted([outer, inner]), 'both group entries stay whole');
  same(await empty(owner), { deleted: 2, skipped: 0 }, 'owner deletes both group entries');

  // Skipped tops stay whole, counted in skipped and never reported; read/edit skip, manage deletes.
  const keep = await make('Keep read');
  const lim = await make('Limit read', keep);
  const editKeep = await make('Keep edit');
  const editChild = await make('Limit edit', editKeep);
  const okTop = await make('Ok top');
  const okKid = await make('Ok kid', okTop);
  await grantOk(lim, 'read');
  await grantOk(editChild, 'edit');
  await grantOk(okKid, 'manage');
  await trash(keep);
  await trash(editKeep);
  await trash(okTop);
  const threeTops = sorted([keep, editKeep, okTop]);
  same(await listed(member), threeTops, 'member manages three tops');
  const refused = await call(member, 'POST', path);
  same(refused.status, 200, 'skip is a 200, not a 403');
  same(refused.json, { deleted: 1, skipped: 2 }, 'one deleted, two skipped');
  same(Object.keys(refused.json as object).sort(), ['deleted', 'skipped'], 'exact keys');
  const text = JSON.stringify(refused.json);
  const leaked = [keep, lim, editKeep, editChild, okTop].some((id) => text.includes(id));
  same(leaked, false, 'no ID reported');
  const twoKept = sorted([keep, editKeep]);
  same(await listed(owner), twoKept, 'skipped tops stay whole');
  for (const id of [okTop, okKid]) same(await gone(id), missing, 'ok subtree gone');
  same(await empty(member), { deleted: 0, skipped: 2 }, 'repeat skips same two');
  same(await listed(owner), twoKept, 'repeating deleted nothing else');
  same(await empty(owner), { deleted: 2, skipped: 0 }, 'owner deletes the two');
  same(await listed(owner), [], 'nothing left after owner empties');

  // Another workspace never leaks into this workspace's empty action.
  const foreignWs = await workspace(member, `foreign-empty-${member.slice(0, 8)}`);
  const foreignRes = await call(member, 'POST', `/v1/workspaces/${foreignWs}/pages`, {
    title: 'F',
  });
  await trash((foreignRes.json as PageShape).id, member);
  const localTrash = await make('Local trash');
  await trash(localTrash);
  same(
    await code(owner, 'POST', `/v1/workspaces/${foreignWs}/trash/empty`),
    forbidden,
    'foreign ws',
  );
  same(await empty(owner), { deleted: 1, skipped: 0 }, 'local empty');
  const foreignTrash = await call(member, 'GET', `/v1/workspaces/${foreignWs}/trash`);
  same((foreignTrash.json as { pages: TrashShape[] }).pages.length, 1, 'foreign trash untouched');
}
