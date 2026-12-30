/** Sends one request as the user and gives the status with the parsed body, or null without one. */
export type FeatureCall = (
  user: string,
  method: string,
  path: string,
  body?: unknown,
) => Promise<{ readonly status: number; readonly json: unknown }>;

export interface FeatureUsers {
  readonly owner: string;
  readonly member: string;
  readonly outsider: string;
}

type Same = (actual: unknown, expected: unknown, label: string) => void;
type PageJson = {
  readonly id: string;
  readonly title: string;
  readonly parentId: string | null;
  readonly icon: string | null;
  readonly cover: string | null;
};
type TrashJson = {
  readonly id: string;
  readonly title: string;
  readonly icon: string | null;
  readonly trashedAt: string;
  readonly trashedBy: { readonly userId: string; readonly displayName: string | null } | null;
  readonly parentId: string | null;
  readonly restoresToRoot: boolean;
};

export const VALID_ICONS = ['😀', '❤', '❤️', '👨‍👩‍👧‍👦', '🇮🇩', '1️⃣', '👍🏽', '🏴󠁧󠁢󠁥󠁮󠁧󠁿'] as const;
export const INVALID_ICONS: readonly unknown[] = [
  '',
  ' ',
  'a',
  '1',
  '#',
  'é',
  '中',
  '😀😀',
  '😀 ',
  'a😀',
  '😀\u0301',
  '🇮',
  '\ud83d',
  '\u200d',
  // One grapheme of 35 bytes.
  '👩🏻‍❤️‍💋‍👨🏼',
  1,
  {},
  ['😀'],
];
const COVER = 'https://example.com/a%20b.png?x=1#y';
export const VALID_COVERS = [
  COVER,
  'http://localhost:9000/ä',
  'https://example.com/@user/%22%3Ca%3E.png?by=a@b.example#@',
  `https://example.com/${'x'.repeat(1_980)}`,
] as const;
export const INVALID_COVERS: readonly unknown[] = [
  '',
  'example.com/a.png',
  '/a.png',
  'https:example.com',
  'https://',
  'ftp://example.com/a',
  'javascript:alert(1)',
  'data:image/png;base64,AAAA',
  ' https://example.com',
  'https://example.com/a b',
  'https://example.com/\n',
  'https://example.com/\u0000',
  'https://example.com/\ud800',
  'https:\\\\example.com',
  // User names and passwords, also empty ones and one after a third slash, which `URL` accepts.
  'https://user@example.com/a',
  'https://user:secret@example.com/a',
  'https://:secret@example.com',
  'https://@example.com/a',
  'https://:@example.com/a',
  'https:///user@example.com/a',
  'https://user@example.com?a',
  ...['"', "'", '<', '>', '\\', '\t', '\u0085', '\u007f', '\u00a0', '\u2028'].flatMap((bad) => [
    `https://example.com/a${bad}b`,
    `https://example.com/?a=${bad}`,
    `https://example.com/#${bad}`,
  ]),
  'https://a.example/x");background:url("//evil.example/y',
  'https:///example.com/a',
  `https://example.com/${'x'.repeat(1_981)}`,
  7,
  [COVER],
];

/**
 * One story over HTTP that both stores must tell in the same way, so the unit and the Postgres
 * integration test share it. `owner` and `member` belong to the workspace, `outsider` does not.
 */
export async function runPageFeatureCases(
  call: FeatureCall,
  { owner, member, outsider }: FeatureUsers,
  same: Same,
): Promise<void> {
  const made = async (user: string, name: string): Promise<string> => {
    const slug = `${name}-${user.slice(0, 8)}`;
    const { status, json } = await call(user, 'POST', '/v1/workspaces', { name, slug });
    same(status, 201, `workspace ${name}`);
    return (json as { id: string }).id;
  };
  // Creating a workspace is what makes the other users known.
  await made(member, 'elsewhere');
  await made(outsider, 'foreign');
  const ws = await made(owner, 'features');
  const base = `/v1/workspaces/${ws}`;
  same((await call(owner, 'POST', `${base}/members`, { userId: member })).status, 201, 'member');

  /** The status, and the error code if there is one. */
  const code = async (user: string, method: string, path: string, body?: unknown) => {
    const { status, json } = await call(user, method, path, body);
    if (status < 400) return status;
    const { error } = json as { error: string | { code: string } };
    return `${status} ${typeof error === 'string' ? error : error.code}`;
  };
  const get = async <T>(user: string, path: string): Promise<T> => {
    const { status, json } = await call(user, 'GET', path);
    same(status, 200, `GET ${path}`);
    return json as T;
  };
  const make = async (title: string, parentId: string | null = null): Promise<string> => {
    const { status, json } = await call(owner, 'POST', `${base}/pages`, { title, parentId });
    same(status, 201, `page ${title}`);
    return (json as PageJson).id;
  };
  const titles = (pages: readonly { readonly title: string }[]) => pages.map(({ title }) => title);
  const list = async (user: string) => titles(await get<PageJson[]>(user, `${base}/pages`));
  const favorites = async (user: string) =>
    titles((await get<{ favorites: PageJson[] }>(user, `${base}/favorites`)).favorites);
  const trash = async (user: string) =>
    (await get<{ pages: TrashJson[] }>(user, `${base}/trash`)).pages;
  const grant = async (pageId: string, userId: string, level: string) =>
    same(
      await code(owner, 'PUT', `${base}/pages/${pageId}/grants/${userId}`, { level }),
      200,
      `grant ${level}`,
    );
  const places = async (user: string) =>
    (await trash(user)).map((entry) => [entry.title, entry.parentId, entry.restoresToRoot]);
  const page = (id: string, action = '') => `/v1/pages/${id}${action}`;
  const forGood = (id: string) => page(id, '?permanent=true');
  const missing = '404 page_not_found';
  const unknownId = '00000000-0000-4000-8000-00000000dead';

  // Icons and covers.
  const plain = await call(owner, 'POST', `${base}/pages`, { title: 'Styled' });
  const styled = plain.json as PageJson;
  same([styled.icon, styled.cover], [null, null], 'no icon and cover by default');
  const created = await call(owner, 'POST', `${base}/pages`, {
    title: 'Created',
    icon: '📚',
    cover: COVER,
  });
  const { icon, cover } = created.json as PageJson;
  same([created.status, icon, cover], [201, '📚', COVER], 'created with icon and cover');
  for (const value of VALID_ICONS) {
    const { json } = await call(owner, 'PATCH', page(styled.id), { icon: value });
    same((json as PageJson).icon, value, `icon ${value}`);
  }
  for (const value of VALID_COVERS) {
    const { json } = await call(owner, 'PATCH', page(styled.id), { cover: value });
    same((json as PageJson).cover, value, `cover ${value}`);
  }
  const before = (await get<PageJson[]>(owner, `${base}/pages`)).find(({ id }) => id === styled.id);
  for (const [field, values] of [
    ['icon', INVALID_ICONS],
    ['cover', INVALID_COVERS],
  ] as const)
    for (const value of values) {
      const body = { title: 'Refused', [field]: value };
      const label = `${field} ${JSON.stringify(value)}`;
      same(await code(owner, 'PATCH', page(styled.id), body), '400 invalid_body', label);
      same(await code(owner, 'POST', `${base}/pages`, body), '400 invalid_body', label);
    }
  same(await code(owner, 'PATCH', page(styled.id), {}), '400 invalid_body', 'empty patch');
  same(
    (await get<PageJson[]>(owner, `${base}/pages`)).find(({ id }) => id === styled.id),
    before,
    'refused values change nothing',
  );
  const renamed = await call(owner, 'PATCH', page(styled.id), { title: 'Renamed' });
  same(
    [(renamed.json as PageJson).icon, (renamed.json as PageJson).cover],
    [before?.icon, before?.cover],
    'a rename keeps both',
  );
  const cleared = await call(owner, 'PATCH', page(styled.id), { icon: null });
  same(
    [(cleared.json as PageJson).icon, (cleared.json as PageJson).cover],
    [null, before?.cover],
    'null clears only its own field',
  );
  await grant(styled.id, member, 'comment');
  same(await code(member, 'PATCH', page(styled.id), { icon: '😀' }), '403 forbidden', 'comment');
  await grant(styled.id, member, 'edit');
  same(await code(member, 'PATCH', page(styled.id), { icon: '😀' }), 200, 'edit sets the icon');
  same(await code(member, 'POST', page(styled.id, '/trash')), '403 forbidden', 'edit cannot trash');
  for (const id of [styled.id, (created.json as PageJson).id])
    same(await code(owner, 'DELETE', page(id)), 204, 'DELETE of a leaf works as before');

  // A tree: Top > (Mid > (Deep, Early), Side), and Other.
  const top = await make('Top');
  const mid = await make('Mid', top);
  const deep = await make('Deep', mid);
  const early = await make('Early', mid);
  const earlyChild = await make('Early child', early);
  const side = await make('Side', top);
  const other = await make('Other');
  const all = ['Top', 'Mid', 'Deep', 'Early', 'Early child', 'Side', 'Other'];
  same(await list(owner), all, 'the tree');

  // Favorites.
  const favorite = (id: string) => `${base}/favorites/${id}`;
  same(await favorites(owner), [], 'no favorites');
  for (const id of [deep, other, top, side, other])
    same(await code(owner, 'PUT', favorite(id)), 204, 'favorite');
  same(await favorites(owner), ['Deep', 'Other', 'Top', 'Side'], 'kept in the order of adding');
  same(await favorites(member), [], 'favorites belong to one user');
  const order = async (user: string, pageIds: unknown) =>
    code(user, 'PUT', `${base}/favorites-order`, { pageIds });
  same(await order(owner, [top, deep, side, other]), 200, 'new order');
  same(await favorites(owner), ['Top', 'Deep', 'Side', 'Other'], 'ordered');
  for (const wrong of [
    [top, deep, side],
    [top, deep, side, side],
    [top, deep, side, mid],
    [top, deep, side, unknownId],
    [top, deep, side, other, unknownId],
    'x',
    [1],
  ])
    same(await order(owner, wrong), '400 invalid_body', `order ${JSON.stringify(wrong)}`);
  same(
    await code(owner, 'PUT', `${base}/favorites-order`, { pageIds: [], more: 1 }),
    '400 invalid_body',
    'extra key',
  );
  same(await code(owner, 'PUT', favorite(unknownId)), missing, 'unknown page');
  same(await code(owner, 'PUT', favorite('x')), '400 invalid_page_id', 'no UUID');
  same(await code(owner, 'POST', favorite(top)), '405 method_not_allowed', 'method');
  for (const path of ['favorites', 'trash'])
    for (const at of [base, `/v1/workspaces/${unknownId}`])
      same(await code(outsider, 'GET', `${at}/${path}`), '404 workspace_not_found', path);
  for (const method of ['PUT', 'DELETE'])
    same(await code(outsider, method, favorite(top)), '404 workspace_not_found', method);

  // A favorite that is denied disappears, keeps its place, and gives nothing away.
  for (const id of [other, side, top]) await code(member, 'PUT', favorite(id));
  await grant(side, member, 'none');
  same(await favorites(member), ['Other', 'Top'], 'a denied favorite is not listed');
  same(await code(member, 'PUT', favorite(side)), missing, 'a denied page cannot be added');
  same(await order(member, [top, side, other]), '400 invalid_body', 'order with a denied page');
  same(await order(member, [top, other]), 200, 'order without the denied page');
  await grant(side, member, 'manage');
  same(await favorites(member), ['Top', 'Side', 'Other'], 'back in its place');
  same(await code(member, 'DELETE', favorite(side)), 204, 'remove');
  for (const id of [side, unknownId])
    same(await code(member, 'DELETE', favorite(id)), 204, 'removing says nothing about a page');
  same(await favorites(member), ['Top', 'Other'], 'removed');

  // Trash. Early goes first on its own, then Mid with what is left below it.
  same(await code(owner, 'POST', page(early, '/restore')), '409 page_not_in_trash', 'not trashed');
  same(await code(owner, 'DELETE', forGood(early)), '409 page_not_in_trash', 'not trashed');
  same(await code(owner, 'DELETE', page(early, '?permanent=1')), '400 invalid_query', 'permanent');
  same(await code(owner, 'GET', page(early, '/trash')), '405 method_not_allowed', 'GET trash');
  same(await code(owner, 'POST', page(early, '/trash')), 204, 'trash Early');
  same(
    await list(owner),
    all.filter((title) => !title.startsWith('Early')),
    'the subtree is gone',
  );
  same(await code(owner, 'DELETE', page(early)), missing, 'an old client cannot delete it');
  same(await code(owner, 'POST', page(mid, '/trash')), 204, 'trash Mid');
  same(await list(owner), ['Top', 'Side', 'Other'], 'Mid and Deep are gone');
  same(await favorites(owner), ['Top', 'Side', 'Other'], 'the favorite of Deep is hidden');
  const update = { update: 'AQI=' };
  for (const id of [mid, deep, early, earlyChild]) {
    const routes: readonly (readonly [string, string, unknown?])[] = [
      ['PATCH', page(id), { title: 'x' }],
      ['PATCH', page(id), { icon: '😀' }],
      ['PATCH', page(id), { parentId: null }],
      ['DELETE', page(id)],
      ['POST', page(id, '/trash')],
      ['GET', `${base}/pages/${id}/breadcrumbs`],
      ['GET', `${base}/pages/${id}/updates`],
      ['POST', `${base}/pages/${id}/updates`, update],
      ['GET', `${base}/pages/${id}/grants`],
      ['PUT', `${base}/pages/${id}/grants/${member}`, { level: 'none' }],
      ['DELETE', `${base}/pages/${id}/grants/${member}`],
      ['PUT', favorite(id)],
    ];
    for (const [method, path, body] of routes)
      same(await code(owner, method, path, body), missing, `${method} ${path}`);
    for (const [method, path, body] of [
      ['POST', `${base}/pages`, { title: 'x', parentId: id }],
      ['PATCH', page(other), { parentId: id }],
    ] as const)
      same(await code(owner, method, path, body), '400 invalid_parent', 'a parent in the trash');
  }
  for (const id of [deep, earlyChild])
    for (const [method, path] of [
      ['POST', page(id, '/restore')],
      ['DELETE', forGood(id)],
    ] as const)
      same(await code(owner, method, path), missing, 'hidden inside another entry');
  const found = await get<{ pages: PageJson[] }>(owner, `${base}/search?q=e`);
  same(titles(found.pages), ['Side', 'Other'], 'search');
  same(
    await code(owner, 'DELETE', page(top)),
    '409 page_has_children',
    'live and trashed children',
  );

  // The list of the trash: newest first.
  const entries = await trash(owner);
  same(
    entries.map(({ title, parentId, restoresToRoot }) => [title, parentId, restoresToRoot]),
    [
      ['Mid', top, false],
      ['Early', null, true],
    ],
    'the parent of Early is in the trash too',
  );
  const [entry] = entries;
  same(
    Object.keys(entry ?? {}).sort(),
    ['icon', 'id', 'parentId', 'restoresToRoot', 'title', 'trashedAt', 'trashedBy'],
    'fields of an entry',
  );
  same(entry?.trashedBy, { userId: owner, displayName: owner }, 'who');
  same(new Date(entry?.trashedAt ?? '').toISOString(), entry?.trashedAt, 'when');

  // Only managers see, restore and delete an entry. A denied parent is not named.
  same(titles(await trash(member)), ['Mid', 'Early'], 'every member has manage by default');
  await grant(top, member, 'edit');
  same(await trash(member), [], 'edit is not enough');
  for (const [method, path] of [
    ['POST', page(mid, '/restore')],
    ['DELETE', forGood(mid)],
    ['POST', page(mid, '/trash')],
  ] as const) {
    same(await code(member, method, path), missing, 'no manage');
    same(await code(outsider, method, path), missing, 'not a member');
  }
  await grant(top, member, 'manage');

  // Restoring brings back exactly what the deletion of Mid hid, and Early stays.
  const restored = await call(member, 'POST', page(mid, '/restore'));
  same([restored.status, (restored.json as PageJson).parentId], [200, top], 'back below Top');
  same(await list(owner), ['Top', 'Mid', 'Deep', 'Side', 'Other'], 'Early stays in the trash');
  same(await favorites(owner), ['Top', 'Deep', 'Side', 'Other'], 'Deep has its old place');
  same(await code(owner, 'POST', page(mid, '/restore')), '409 page_not_in_trash', 'restored twice');
  same(await places(owner), [['Early', mid, false]], 'the parent of Early is visible again');

  // A move takes the trashed child along, and a restore without a live parent goes to the root.
  same(await code(owner, 'PATCH', page(mid), { parentId: other }), 200, 'move Mid below Other');
  same(await code(owner, 'POST', page(early, '/restore')), 200, 'restore in the moved parent');
  const crumbs = await get<{ ancestors: PageJson[] }>(
    owner,
    `${base}/pages/${earlyChild}/breadcrumbs`,
  );
  same(titles(crumbs.ancestors), ['Other', 'Mid', 'Early'], 'ancestors after move and restore');
  same(await code(owner, 'POST', page(early, '/trash')), 204, 'trash Early again');
  same(await code(owner, 'POST', page(other, '/trash')), 204, 'trash its grandparent');
  same(
    await places(owner),
    [
      ['Other', null, false],
      ['Early', null, true],
    ],
    'only a page that was not at the root before is marked',
  );
  const toRoot = await call(owner, 'POST', page(early, '/restore'));
  same([toRoot.status, (toRoot.json as PageJson).parentId], [200, null], 'Early goes to the root');
  const rootCrumbs = await get<{ ancestors: PageJson[] }>(
    owner,
    `${base}/pages/${earlyChild}/breadcrumbs`,
  );
  same(titles(rootCrumbs.ancestors), ['Early'], 'ancestors after a restore to the root');
  same(await code(owner, 'POST', page(other, '/restore')), 200, 'restore Other');
  same(await list(owner), all, 'all pages are back');

  // A parent the caller may not see is not named, and the page still returns to it.
  await grant(other, member, 'none');
  await grant(deep, member, 'manage');
  same(await code(member, 'POST', page(deep, '/trash')), 204, 'manage below a denied page');
  const atRoot = [['Deep', null, false]];
  same(await places(member), atRoot, 'a denied parent looks like no parent');
  same(await code(owner, 'POST', page(other, '/trash')), 204, 'the denied parent goes too');
  same(await places(member), [['Deep', null, true]], 'only the way to the root is told');
  same(await code(owner, 'POST', page(other, '/restore')), 200, 'the denied parent is back');
  same(await places(member), atRoot, 'and the mark is gone');
  const below = await call(member, 'POST', page(deep, '/restore'));
  same([below.status, (below.json as PageJson).parentId], [200, null], 'nor in the answer');
  same(
    (await get<PageJson[]>(owner, `${base}/pages`)).find(({ id }) => id === deep)?.parentId,
    mid,
    'but the page is back in its place',
  );
  same(await code(member, 'POST', page(mid, '/trash')), missing, 'a denied page looks missing');

  // Deleting for good needs manage on every page that goes, and takes everything below along.
  await grant(other, member, 'manage');
  await grant(deep, member, 'read');
  same(await code(owner, 'POST', page(mid, '/trash')), 204, 'trash Mid');
  same(await code(member, 'DELETE', forGood(mid)), '403 forbidden', 'one page is not theirs');
  same(titles(await trash(owner)), ['Mid'], 'nothing was deleted');
  same(await code(owner, 'DELETE', forGood(mid)), 204, 'for good');
  same(await trash(owner), [], 'the trash is empty');
  for (const id of [mid, deep])
    for (const [method, path] of [
      ['POST', page(id, '/restore')],
      ['DELETE', forGood(id)],
      ['DELETE', page(id)],
    ] as const)
      same(await code(owner, method, path), missing, 'gone');
  same(await favorites(owner), ['Top', 'Side', 'Other'], 'its favorite is gone too');

  // An entry inside another entry goes with it.
  same(await code(owner, 'POST', page(earlyChild, '/trash')), 204, 'trash the child');
  same(await code(owner, 'DELETE', page(early)), '409 page_has_children', 'a child in the trash');
  same(await code(owner, 'POST', page(early, '/trash')), 204, 'trash the parent');
  same(await code(owner, 'DELETE', forGood(early)), 204, 'the parent for good');
  same(await code(owner, 'POST', page(earlyChild, '/restore')), missing, 'the child went along');
  same(await list(owner), ['Top', 'Side', 'Other'], 'the rest is untouched');
}
